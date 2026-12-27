/** Polished `tool.call.toolview` cards for the 9 companion tools and 2 QQ tools (`ui-avenlo-memory`). */
import { memo, useMemo, type ComponentType, type ReactNode } from 'react'
import {
  IconChecklistOutlineRegular,
  IconClockOutlineRegular,
  IconEnhanceOutlineRegular,
  IconGaugeOutlineRegular,
  IconInfoOutlineRegular,
  IconPersonalizationOutlineRegular,
  IconSlidersTwoOutlineRegular,
  IconSparkleRegular,
  IconUserOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  AvenloKeyValueCard,
  extractFirstTextContent,
  isPlainRecord,
  parseToolJsonObject,
  truncateInline,
  type AvenloKeyValueField,
  type AvenloKeyValueListItem,
  type AvenloToolStatus,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import {
  collectToolArgsRecord,
  detectToolViewLocale,
  extractToolErrorMessage,
  formatToolDate,
  lifecycleStatusLabel,
  readToolArgString,
  readToolArgValue,
  resolveBaseToolStatus,
  translateToolView,
  useSafeToolDisclosure,
  type AvenloToolViewProps,
  type ToolBlockLike,
  type ToolViewLocale,
  type ToolViewLocaleKey,
} from './toolview-locales.ts'
import { QqListContactsToolView, QqSendToolView } from './qq/qq-toolviews.tsx'

export { QqListContactsToolView, QqSendToolView }

const MAX_LIST_ITEMS = 16

interface ToolViewSpec {
  readonly title: string
  readonly summary?: string | undefined
  readonly status?: AvenloToolStatus | undefined
  readonly statusLabel?: string | undefined
  readonly fields?: readonly AvenloKeyValueField[] | undefined
  readonly items?: readonly AvenloKeyValueListItem[] | undefined
  readonly note?: string | undefined
  readonly errorText?: string | undefined
}

interface BuildContext {
  readonly block: ToolBlockLike
  readonly status: AvenloToolStatus
  readonly locale: ToolViewLocale
  readonly parsed: Record<string, unknown> | null
  readonly rawText: string
}

const strVal = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined)
const numVal = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function errorFor(status: AvenloToolStatus, block: ToolBlockLike, locale: ToolViewLocale): string | undefined {
  if (status !== 'error' && status !== 'stopped') return undefined
  return extractToolErrorMessage(block, translateToolView(locale, status === 'stopped' ? 'stoppedDetailFallback' : 'errorDetailFallback'))
}

function createKeyValueToolView(icon: ReactNode, build: (ctx: BuildContext) => ToolViewSpec): ComponentType<AvenloToolViewProps> {
  return memo(function CompanionOrQqToolView(props: AvenloToolViewProps) {
    const disclosure = useSafeToolDisclosure(props.useDisclosure)
    const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
    const baseStatus = resolveBaseToolStatus(props.phase, props.block)
    const spec = useMemo(() => {
      const rawText = baseStatus === 'done' ? extractFirstTextContent(props.block.content) : ''
      const parsed = rawText.length > 0 ? parseToolJsonObject(rawText) : null
      return build({ block: props.block, status: baseStatus, locale, parsed, rawText })
    }, [props.block, baseStatus, locale])
    const effectiveStatus = spec.status ?? baseStatus
    return (
      <AvenloKeyValueCard
        toolName={props.toolName}
        icon={icon}
        title={spec.title}
        summary={spec.summary}
        status={effectiveStatus}
        statusLabel={spec.statusLabel ?? lifecycleStatusLabel(locale, effectiveStatus)}
        fields={spec.fields}
        items={spec.items}
        note={spec.note}
        errorText={spec.errorText ?? errorFor(baseStatus, props.block, locale)}
        open={disclosure.expanded}
        onToggle={disclosure.toggle}
        inspect={props.inspect}
        inspectLabel={translateToolView(locale, 'inspectCall')}
      />
    )
  })
}

function pctFromUnit(value: unknown, invert = false): number | undefined {
  const n = numVal(value)
  if (n === undefined) return undefined
  let normalized: number
  if (n >= 0 && n <= 1) normalized = (invert ? 1 - n : n) * 100
  else normalized = invert ? 100 - n : n
  return Math.max(0, Math.min(100, Math.round(normalized)))
}

function formatSignedDelta(label: string, value: unknown): string | null {
  const n = numVal(value)
  if (n === undefined || n === 0) return null
  const pts = Math.abs(n) <= 1 ? Math.round(n * 100) : Math.round(n)
  return pts === 0 ? null : `${label} ${pts > 0 ? '+' : ''}${String(pts)}%`
}

function parsePipeFields(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of raw.split('|')) {
    const idx = part.indexOf('=')
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim()
  }
  return out
}

function stripParensMetric(raw: string): string {
  return raw.replace(/\s*\([^)]*=\s*[-0-9.]+[^)]*\)/gu, '').trim()
}

function lookupLabel(map: Readonly<Record<string, ToolViewLocaleKey>>, raw: unknown, locale: ToolViewLocale): string {
  if (typeof raw !== 'string') return ''
  const key = map[raw]
  return key !== undefined ? translateToolView(locale, key) : ''
}

function parseCompanionGet(rawText: string, json: Record<string, unknown> | null) {
  if (json !== null) {
    const persona = isPlainRecord(json.persona) ? json.persona : undefined
    const current = isPlainRecord(json.current) ? json.current : undefined
    const basePersona = persona ?? (current !== undefined && isPlainRecord(current.persona) ? current.persona : undefined)
    let growthRaw: unknown[] = []
    if (Array.isArray(persona?.growth)) growthRaw = persona.growth
    else if (Array.isArray(current?.growth)) growthRaw = current.growth
    const growth = growthRaw.filter(isPlainRecord).map(item => ({
      text: strVal(item.text) ?? '',
      pinned: item.pinned === true,
      disabled: item.enabled === false,
    })).filter(item => item.text.length > 0)
    const moodObj = current !== undefined && isPlainRecord(current.mood) ? current.mood : undefined
    const vitalsObj = current !== undefined && isPlainRecord(current.vitals) ? current.vitals : undefined
    const postureObj = current !== undefined && isPlainRecord(current.posture) ? current.posture : undefined
    return {
      name: strVal(basePersona?.name),
      silent: current?.silent === true || persona?.silent === true,
      description: strVal(basePersona?.description),
      mood: strVal(moodObj?.label),
      vitals: strVal(vitalsObj?.label),
      posture: strVal(postureObj?.label),
      growth,
    }
  }
  if (!rawText.includes('[companion]') && !rawText.includes('persona:')) return null
  let name: string | undefined
  let silent = false
  let description: string | undefined
  let mood: string | undefined
  let vitals: string | undefined
  let posture: string | undefined
  const growth: { text: string; pinned: boolean; disabled: boolean }[] = []
  for (const rawLine of rawText.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('[companion]')) continue
    if (line.startsWith('persona:')) {
      const kv = parsePipeFields(line.slice('persona:'.length))
      name = strVal(kv.name)
      silent = kv.silent === 'true'
    } else if (line.startsWith('description:')) {
      description = strVal(line.slice('description:'.length))
    } else if (line.startsWith('mood:')) {
      mood = strVal(stripParensMetric(line.slice('mood:'.length).trim().split('|')[0] ?? ''))
    } else if (line.startsWith('vitals:')) {
      vitals = strVal(stripParensMetric(line.slice('vitals:'.length).trim().split('|')[0] ?? ''))
    } else if (line.startsWith('posture:')) {
      posture = strVal(line.slice('posture:'.length).trim().split('|')[0] ?? '')
    } else if (line.startsWith('- ')) {
      const strippedId = line.slice(2).replace(/^\[[^\]]*\]\s*/u, '').trim()
      const text = strippedId.replace(/^(?:(?:w=[-0-9.]+|pinned|disabled)\s+)+/u, '').trim()
      if (text.length > 0) growth.push({ text, pinned: /\bpinned\b/u.test(strippedId), disabled: /\bdisabled\b/u.test(strippedId) })
    }
  }
  return { name, silent, description, mood, vitals, posture, growth }
}

/** Toolview card for `avenlo_companion_get` (strips `simulated=true` and growth UUIDs). */
export const CompanionGetToolView = createKeyValueToolView(<IconUserOutlineRegular size={16} />, ({ status, locale, parsed, rawText }) => {
  const title = translateToolView(locale, 'companionGetTitle')
  if (status !== 'done') return { title }
  const data = parseCompanionGet(rawText, parsed)
  if (data === null) return { title }
  const summaryParts = [
    data.name,
    data.mood,
    data.silent ? translateToolView(locale, 'companionGetSilentTag') : undefined,
    data.growth.length > 0 ? translateToolView(locale, 'companionGetGrowthCount', { count: data.growth.length }) : undefined,
  ].filter((v): v is string => v !== undefined)
  const fields: AvenloKeyValueField[] = []
  if (data.name !== undefined) fields.push({ label: translateToolView(locale, 'companionGetPersonaLabel'), value: data.name })
  if (data.mood !== undefined) fields.push({ label: translateToolView(locale, 'companionGetMoodLabel'), value: data.mood })
  if (data.vitals !== undefined) fields.push({ label: translateToolView(locale, 'companionGetVitalsLabel'), value: data.vitals })
  if (data.posture !== undefined) fields.push({ label: translateToolView(locale, 'companionGetPostureLabel'), value: data.posture })
  if (data.growth.length > 0) {
    fields.push({
      label: translateToolView(locale, 'companionGetGrowthLabel'),
      value: translateToolView(locale, 'companionGetGrowthCount', { count: data.growth.length }),
    })
  }
  if (data.description !== undefined) {
    fields.push({ label: translateToolView(locale, 'companionGetDescLabel'), value: truncateInline(data.description, 160) })
  }
  const items: AvenloKeyValueListItem[] = data.growth.slice(0, MAX_LIST_ITEMS).map((entry) => {
    const tags = [
      entry.pinned ? translateToolView(locale, 'companionGetPinnedTag') : '',
      entry.disabled ? translateToolView(locale, 'companionGetDisabledTag') : '',
    ].filter(Boolean)
    return { title: truncateInline(entry.text, 100), meta: tags.length > 0 ? tags.join(' · ') : undefined }
  })
  return { title, summary: summaryParts.join(' · ') || undefined, fields, items }
})

const PROFILE_FIELD_MAP: readonly (readonly [readonly string[], ToolViewLocaleKey])[] = [
  [['name'], 'companionProfileFieldName'],
  [['description'], 'companionProfileFieldDesc'],
  [['style_length', 'styleLength'], 'companionProfileFieldLength'],
  [['sass'], 'companionProfileFieldSass'],
  [['playfulness'], 'companionProfileFieldPlayfulness'],
  [['proactivity'], 'companionProfileFieldProactivity'],
  [['cute'], 'companionProfileFieldCute'],
  [['action'], 'companionProfileFieldAction'],
  [['swear_level', 'swearLevel', 'swear_words', 'swearWords'], 'companionProfileFieldSwear'],
  [['filler'], 'companionProfileFieldFiller'],
  [['self_mock', 'selfMock'], 'companionProfileFieldSelfMock'],
  [['custom_style', 'customStyle'], 'companionProfileFieldCustom'],
  [['user_addresses', 'userAddresses'], 'companionProfileFieldAddresses'],
]

function formatProfileArgValue(value: unknown): string {
  if (typeof value === 'string') return truncateInline(value, 120)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) {
    const names = value.map((entry) => {
      if (typeof entry === 'string') return entry
      if (isPlainRecord(entry) && typeof entry.name === 'string') return entry.name
      return ''
    }).filter(Boolean)
    return names.length > 0 ? names.join('、') : '—'
  }
  return ''
}

/** Toolview card for `avenlo_companion_profile_set` summarizing changed fields and applied/cancelled status. */
export const CompanionProfileSetToolView = createKeyValueToolView(
  <IconPersonalizationOutlineRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const title = translateToolView(locale, 'companionProfileTitle')
    const argsRecord = collectToolArgsRecord(block)
    const changedLabels: string[] = []
    const fields: AvenloKeyValueField[] = []
    for (const [keys, labelKey] of PROFILE_FIELD_MAP) {
      const matched = keys.map(k => argsRecord[k]).find(v => v !== undefined)
      if (matched === undefined) continue
      const label = translateToolView(locale, labelKey)
      changedLabels.push(label)
      const val = formatProfileArgValue(matched)
      if (val.length > 0) fields.push({ label, value: val })
    }
    const sep = locale === 'en' ? ', ' : '、'
    const summary = changedLabels.length > 0 ? changedLabels.join(sep) : strVal(parsed?.name)
    if (status !== 'done') return { title, summary }
    const cancelled = parsed?.cancelled === true
    return {
      title,
      summary,
      status: cancelled ? 'stopped' : 'done',
      statusLabel: translateToolView(locale, cancelled ? 'statusCancelled' : 'statusApplied'),
      fields,
    }
  },
)

const GROWTH_ACTIONS: Readonly<Record<string, ToolViewLocaleKey>> = {
  add: 'growthActionAdd',
  edit: 'growthActionEdit',
  remove: 'growthActionRemove',
}
const GROWTH_LAYERS: Readonly<Record<string, ToolViewLocaleKey>> = {
  evidence: 'growthLayerEvidence',
  pattern: 'growthLayerPattern',
  trait: 'growthLayerTrait',
}
const GROWTH_STREAMS: Readonly<Record<string, ToolViewLocaleKey>> = {
  trait: 'growthStreamTrait',
  subjective_insight: 'growthStreamInsight',
}

/** Toolview card for `avenlo_companion_growth` stripping `source_seq`, `evidence_memory_ids`, and `revision`. */
export const CompanionGrowthToolView = createKeyValueToolView(
  <IconEnhanceOutlineRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const title = translateToolView(locale, 'companionGrowthTitle')
    const actionLabel = lookupLabel(GROWTH_ACTIONS, readToolArgString(block, 'action'), locale)
    const argText = readToolArgString(block, 'text')
    const layerLabel = lookupLabel(GROWTH_LAYERS, readToolArgString(block, 'layer'), locale)
    const streamLabel = lookupLabel(GROWTH_STREAMS, readToolArgString(block, 'stream'), locale)
    let nextStatus = status
    let statusLabel: string | undefined
    if (status === 'done' && parsed !== null) {
      if (parsed.blocked === true) {
        nextStatus = 'stopped'
        statusLabel = translateToolView(locale, 'companionGrowthIncognito')
      } else if (parsed.retained === false) {
        nextStatus = 'stopped'
        statusLabel = translateToolView(locale, 'companionGrowthNotRetained')
      } else if (actionLabel.length > 0) {
        statusLabel = actionLabel
      }
    }
    const summaryParts: string[] = []
    if (actionLabel.length > 0 && statusLabel !== actionLabel) summaryParts.push(actionLabel)
    if (argText !== undefined) summaryParts.push(truncateInline(argText, 64))
    const fields: AvenloKeyValueField[] = []
    if (status === 'done') {
      if (actionLabel.length > 0) fields.push({ label: translateToolView(locale, 'companionGrowthActionLabel'), value: actionLabel })
      if (argText !== undefined) fields.push({ label: translateToolView(locale, 'memoryContentLabel'), value: argText })
      if (layerLabel.length > 0) fields.push({ label: translateToolView(locale, 'companionGrowthLayerLabel'), value: layerLabel })
      if (streamLabel.length > 0) fields.push({ label: translateToolView(locale, 'companionGrowthStreamLabel'), value: streamLabel })
      if (parsed !== null && Array.isArray(parsed.growth)) {
        fields.push({ label: translateToolView(locale, 'companionGrowthTotalLabel'), value: String(parsed.growth.length), mono: true })
      }
    }
    return { title, summary: summaryParts.join(' · ') || undefined, status: nextStatus, statusLabel, fields }
  },
)

/** Toolview card for `avenlo_companion_mood` displaying mood label, reason, and clean delta indicators. */
export const CompanionMoodToolView = createKeyValueToolView(
  <IconSparkleRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const title = translateToolView(locale, 'companionMoodTitle')
    const moodLabel = strVal(parsed?.label) ?? readToolArgString(block, 'label')
    const reason = strVal(parsed?.reason) ?? readToolArgString(block, 'reason')
    const summary = [moodLabel, reason !== undefined ? truncateInline(reason, 48) : undefined].filter(Boolean).join(' · ') || undefined
    if (status !== 'done') return { title, summary }
    const deltas = [
      formatSignedDelta(translateToolView(locale, 'moodDimEnergy'), readToolArgValue(block, 'energy_delta', 'energyDelta')),
      formatSignedDelta(translateToolView(locale, 'moodDimWarmth'), readToolArgValue(block, 'warmth_delta', 'warmthDelta')),
      formatSignedDelta(translateToolView(locale, 'moodDimCalm'), readToolArgValue(block, 'calm_delta', 'calmDelta')),
    ].filter((v): v is string => v !== null)
    const cur = parsed !== null && isPlainRecord(parsed.current) ? parsed.current : undefined
    const stateParts = cur !== undefined
      ? [
        pctFromUnit(cur.energy) !== undefined ? `${translateToolView(locale, 'moodDimEnergy')} ${String(pctFromUnit(cur.energy))}%` : '',
        pctFromUnit(cur.warmth) !== undefined ? `${translateToolView(locale, 'moodDimWarmth')} ${String(pctFromUnit(cur.warmth))}%` : '',
        pctFromUnit(cur.calm) !== undefined ? `${translateToolView(locale, 'moodDimCalm')} ${String(pctFromUnit(cur.calm))}%` : '',
      ].filter(Boolean)
      : []
    const fields: AvenloKeyValueField[] = []
    if (moodLabel !== undefined) fields.push({ label: translateToolView(locale, 'companionMoodLabel'), value: moodLabel })
    if (reason !== undefined) fields.push({ label: translateToolView(locale, 'memoryReasonLabel'), value: reason })
    if (deltas.length > 0) fields.push({ label: translateToolView(locale, 'companionMoodDeltaLabel'), value: deltas.join(' · '), mono: true })
    if (stateParts.length > 0) {
      fields.push({ label: translateToolView(locale, 'companionMoodStateLabel'), value: stateParts.join(' · '), mono: true })
    }
    return { title, summary, fields }
  },
)

const VITALS_EVENTS: Readonly<Record<string, ToolViewLocaleKey>> = {
  ate: 'vitalsEventAte',
  drank: 'vitalsEventDrank',
  slept: 'vitalsEventSlept',
  stayed_up: 'vitalsEventStayedUp',
}

/** Toolview card for `avenlo_companion_vitals` rendering localized event and clean vitals metrics. */
export const CompanionVitalsToolView = createKeyValueToolView(
  <IconGaugeOutlineRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const title = translateToolView(locale, 'companionVitalsTitle')
    const eventLabel = lookupLabel(VITALS_EVENTS, readToolArgString(block, 'event'), locale)
    const vitalsLabel = strVal(parsed?.label)
    const summary = [eventLabel, vitalsLabel].filter(Boolean).join(' · ') || undefined
    if (status !== 'done') return { title, summary }
    const cur = parsed !== null && isPlainRecord(parsed.current) ? parsed.current : undefined
    const metrics = cur !== undefined
      ? [
        pctFromUnit(cur.hunger, true) !== undefined
          ? `${translateToolView(locale, 'vitalsSatiety')} ${String(pctFromUnit(cur.hunger, true))}%`
          : '',
        pctFromUnit(cur.thirst, true) !== undefined
          ? `${translateToolView(locale, 'vitalsHydration')} ${String(pctFromUnit(cur.thirst, true))}%`
          : '',
        pctFromUnit(cur.sleepiness, true) !== undefined
          ? `${translateToolView(locale, 'vitalsEnergy')} ${String(pctFromUnit(cur.sleepiness, true))}%`
          : '',
      ].filter(Boolean)
      : []
    const hints = parsed !== null && Array.isArray(parsed.hints)
      ? parsed.hints.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : []
    const fields: AvenloKeyValueField[] = []
    if (eventLabel.length > 0) fields.push({ label: translateToolView(locale, 'companionVitalsEventLabel'), value: eventLabel })
    if (vitalsLabel !== undefined) fields.push({ label: translateToolView(locale, 'companionVitalsStateLabel'), value: vitalsLabel })
    if (metrics.length > 0) fields.push({ label: translateToolView(locale, 'companionVitalsMetricsLabel'), value: metrics.join(' · '), mono: true })
    if (hints.length > 0) fields.push({ label: translateToolView(locale, 'companionVitalsHintsLabel'), value: hints.join('；') })
    return { title, summary, fields }
  },
)

/** Toolview card for `avenlo_companion_posture` displaying temporary tone label and constraint list. */
export const CompanionPostureToolView = createKeyValueToolView(
  <IconSlidersTwoOutlineRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const title = translateToolView(locale, 'companionPostureTitle')
    const postureLabel = strVal(parsed?.label) ?? readToolArgString(block, 'label')
    const rawConstraints = parsed !== null && Array.isArray(parsed.constraints)
      ? parsed.constraints
      : readToolArgValue(block, 'constraints')
    const constraints = Array.isArray(rawConstraints)
      ? rawConstraints.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : []
    const summaryParts = [
      postureLabel,
      constraints.length > 0 ? translateToolView(locale, 'companionPostureConstraints', { count: constraints.length }) : undefined,
    ].filter((v): v is string => v !== undefined)
    if (status !== 'done') return { title, summary: summaryParts.join(' · ') || undefined }
    const fields = postureLabel !== undefined ? [{ label: translateToolView(locale, 'companionPostureLabel'), value: postureLabel }] : []
    const items = constraints.slice(0, MAX_LIST_ITEMS).map(constraint => ({ title: constraint }))
    return { title, summary: summaryParts.join(' · ') || undefined, fields, items }
  },
)

const LIFE_KINDS: Readonly<Record<string, ToolViewLocaleKey>> = {
  diary: 'lifeKindDiary',
  'diary-edit': 'lifeKindDiaryEdit',
  review: 'lifeKindReview',
  promise: 'lifeKindPromise',
  'promise-status': 'lifeKindPromiseStatus',
  'promise-remove': 'lifeKindPromiseRemove',
  schedule: 'lifeKindSchedule',
  dayplan: 'lifeKindDayplan',
}

function pageCount(page: unknown): number {
  if (!isPlainRecord(page)) return 0
  return numVal(page.count) ?? (Array.isArray(page.items) ? page.items.length : 0)
}

function formatPromiseStatus(raw: unknown, locale: ToolViewLocale): string {
  if (raw === 'done') return translateToolView(locale, 'promiseStatusDone')
  if (raw === 'missed') return translateToolView(locale, 'promiseStatusMissed')
  return translateToolView(locale, 'promiseStatusPending')
}

/** Toolview card for `avenlo_companion_life` stripping `role-self-report` and simulation disclaimers. */
export const CompanionLifeToolView = createKeyValueToolView(
  <IconClockOutlineRegular size={16} />,
  ({ block, status, locale, parsed }) => {
    const argAction = readToolArgString(block, 'action')
    const rawCmd = readToolArgValue(block, 'command')
    const cmd = isPlainRecord(rawCmd) ? rawCmd : undefined
    const isRead = argAction === 'get' || (argAction !== 'write' && parsed !== null && parsed.saved !== true)
    const title = translateToolView(locale, isRead ? 'companionLifeReadTitle' : 'companionLifeWriteTitle')
    const fields: AvenloKeyValueField[] = []
    const items: AvenloKeyValueListItem[] = []
    if (!isRead) {
      const kindLabel = lookupLabel(LIFE_KINDS, strVal(parsed?.kind) ?? strVal(cmd?.kind), locale)
      const cmdDate = strVal(cmd?.date)
      const cmdText = strVal(cmd?.text)
      const cmdTitle = strVal(cmd?.title)
      const wake = numVal(cmd?.wakeHour) ?? numVal(cmd?.wake_hour)
      const sleep = numVal(cmd?.sleepHour) ?? numVal(cmd?.sleep_hour)
      const planItems = Array.isArray(cmd?.items) ? cmd.items.filter(isPlainRecord) : []
      const parts = [kindLabel, cmdDate].filter(Boolean)
      if (cmdText !== undefined) parts.push(truncateInline(cmdText, 56))
      else if (cmdTitle !== undefined) parts.push(truncateInline(cmdTitle, 56))
      else if (strVal(cmd?.status) !== undefined) parts.push(formatPromiseStatus(cmd?.status, locale))
      else if (wake !== undefined && sleep !== undefined) {
        parts.push(translateToolView(locale, 'companionLifeScheduleHours', { wake, sleep }))
      } else if (planItems.length > 0) {
        parts.push(translateToolView(locale, 'companionLifeSummaryPlan', { count: planItems.length }))
      }
      if (status === 'done') {
        if (kindLabel.length > 0) fields.push({ label: translateToolView(locale, 'companionLifeKindLabel'), value: kindLabel })
        if (cmdDate !== undefined) fields.push({ label: translateToolView(locale, 'companionLifeDateLabel'), value: cmdDate })
        if (cmdText !== undefined) fields.push({ label: translateToolView(locale, 'memoryContentLabel'), value: cmdText })
        if (wake !== undefined && sleep !== undefined) {
          fields.push({
            label: translateToolView(locale, 'lifeKindSchedule'),
            value: translateToolView(locale, 'companionLifeScheduleHours', { wake, sleep }),
          })
        }
        for (const entry of planItems.slice(0, MAX_LIST_ITEMS)) {
          const activity = strVal(entry.activity)
          if (activity === undefined) continue
          const start = strVal(entry.start)
          const end = strVal(entry.end)
          items.push({
            title: activity,
            meta: start !== undefined && end !== undefined ? `${start}–${end}` : undefined,
            detail: strVal(entry.detail),
          })
        }
      }
      return { title, summary: parts.join(' · ') || undefined, fields, items }
    }
    if (status !== 'done' || parsed === null) return { title }
    const todayObj = isPlainRecord(parsed.today) ? parsed.today : undefined
    const counts = [
      pageCount(parsed.diary) > 0 ? translateToolView(locale, 'companionLifeSummaryDiary', { count: pageCount(parsed.diary) }) : '',
      pageCount(parsed.reviews) > 0 ? translateToolView(locale, 'companionLifeSummaryReview', { count: pageCount(parsed.reviews) }) : '',
      pageCount(parsed.promises) > 0
        ? translateToolView(locale, 'companionLifeSummaryPromise', { count: pageCount(parsed.promises) })
        : '',
      todayObj !== undefined && pageCount(todayObj.items) > 0
        ? translateToolView(locale, 'companionLifeSummaryPlan', { count: pageCount(todayObj.items) })
        : '',
    ].filter(Boolean)
    const day = strVal(parsed.day)
    if (day !== undefined) fields.push({ label: translateToolView(locale, 'companionLifeDateLabel'), value: day })
    const sched = isPlainRecord(parsed.schedule) ? parsed.schedule : undefined
    if (sched !== undefined && numVal(sched.wakeHour) !== undefined && numVal(sched.sleepHour) !== undefined) {
      fields.push({
        label: translateToolView(locale, 'lifeKindSchedule'),
        value: translateToolView(locale, 'companionLifeScheduleHours', {
          wake: numVal(sched.wakeHour) ?? 8,
          sleep: numVal(sched.sleepHour) ?? 23,
        }),
      })
    }
    const diaries = isPlainRecord(parsed.diary) && Array.isArray(parsed.diary.items) ? parsed.diary.items.filter(isPlainRecord) : []
    for (const d of diaries.slice(0, 4)) {
      const text = strVal(d.text)
      if (text !== undefined) {
        items.push({
          title: `${translateToolView(locale, 'lifeKindDiary')} · ${strVal(d.date) ?? ''}`.trim(),
          meta: strVal(d.moodLabel),
          detail: truncateInline(text, 120),
        })
      }
    }
    const promises = isPlainRecord(parsed.promises) && Array.isArray(parsed.promises.items)
      ? parsed.promises.items.filter(isPlainRecord)
      : []
    for (const p of promises.slice(0, 6)) {
      const text = strVal(p.text)
      if (text === undefined) continue
      const dueStr = formatToolDate(p.dueAt, locale)
      const statusStr = formatPromiseStatus(p.status, locale)
      let tone: AvenloKeyValueListItem['tone'] = 'neutral'
      if (p.status === 'done') tone = 'success'
      else if (p.status === 'missed') tone = 'warn'
      items.push({ title: truncateInline(text, 96), meta: dueStr.length > 0 ? `${statusStr} · ${dueStr}` : statusStr, tone })
    }
    return { title, summary: counts.length > 0 ? counts.join(' · ') : translateToolView(locale, 'companionLifeEmpty'), fields, items }
  },
)

const BODY_ACTIONS: Readonly<Record<string, ToolViewLocaleKey>> = {
  get: 'bodyActionGet',
  comfort: 'bodyActionComfort',
  annoy: 'bodyActionAnnoy',
  calm: 'bodyActionCalm',
  reroll: 'bodyActionReroll',
}

function parseBodyPayload(rawText: string, json: Record<string, unknown> | null, locale: ToolViewLocale) {
  if (json !== null) {
    if (json.enabled === false) return { enabled: false }
    const phaseObj = isPlainRecord(json.phase) ? json.phase : undefined
    const physObj = isPlainRecord(json.physical) ? json.physical : undefined
    const physParts = physObj !== undefined
      ? [
        pctFromUnit(physObj.hunger, true) !== undefined
          ? `${translateToolView(locale, 'vitalsSatiety')} ${String(pctFromUnit(physObj.hunger, true))}%`
          : '',
        pctFromUnit(physObj.thirst, true) !== undefined
          ? `${translateToolView(locale, 'vitalsHydration')} ${String(pctFromUnit(physObj.thirst, true))}%`
          : '',
        pctFromUnit(physObj.sleepiness, true) !== undefined
          ? `${translateToolView(locale, 'vitalsEnergy')} ${String(pctFromUnit(physObj.sleepiness, true))}%`
          : '',
      ].filter(Boolean)
      : []
    const hormonesObj = isPlainRecord(json.hormones) ? json.hormones : undefined
    const hormoneParts = hormonesObj !== undefined
      ? Object.entries(hormonesObj)
        .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0)
        .slice(0, 4)
        .map(([k, v]) => `${k} ${String(Math.round(v * 100) / 100)}`)
      : []
    const symptoms = Array.isArray(json.symptoms)
      ? json.symptoms.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).join('、')
      : undefined
    return {
      enabled: true,
      mood: strVal(json.moodLabel),
      phase: strVal(phaseObj?.name) ?? strVal(phaseObj?.phase),
      physical: physParts.join(' · ') || undefined,
      hormones: hormoneParts.join(' · ') || undefined,
      symptoms: symptoms !== undefined && symptoms.length > 0 ? symptoms : undefined,
    }
  }
  if (!rawText.includes('[companion_body]')) return null
  let enabled = true
  let mood: string | undefined
  let phase: string | undefined
  let physical: string | undefined
  let hormones: string | undefined
  let symptoms: string | undefined
  for (const rawLine of rawText.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.startsWith('[companion_body]')) {
      const kv = parsePipeFields(line.slice('[companion_body]'.length))
      if (kv.enabled === 'false') enabled = false
      mood = strVal(kv.mood)
      phase = strVal(kv.phase)
    } else if (line.startsWith('physical:')) {
      physical = strVal(
        line.slice('physical:'.length)
          .replace(/\bhunger=/gu, `${translateToolView(locale, 'vitalsSatiety')} `)
          .replace(/\bthirst=/gu, `${translateToolView(locale, 'vitalsHydration')} `)
          .replace(/\bsleepiness=/gu, `${translateToolView(locale, 'vitalsEnergy')} `)
          .replace(/\btemp=/gu, ''),
      )
    } else if (line.startsWith('hormones:')) {
      hormones = strVal(line.slice('hormones:'.length).replaceAll('=', ' '))
    } else if (line.startsWith('cycle:')) {
      symptoms = strVal(parsePipeFields(line.slice('cycle:'.length)).symptoms)
    }
  }
  return { enabled, mood, phase, physical, hormones, symptoms }
}

/** Toolview card for `avenlo_companion_body` stripping `simulated=true` dev DSL. */
export const CompanionBodyToolView = createKeyValueToolView(
  <IconInfoOutlineRegular size={16} />,
  ({ block, status, locale, parsed, rawText }) => {
    const title = translateToolView(locale, 'companionBodyTitle')
    const actionLabel = lookupLabel(BODY_ACTIONS, readToolArgString(block, 'action'), locale)
    if (status !== 'done') return { title, summary: actionLabel || undefined }
    const body = parseBodyPayload(rawText, parsed, locale)
    if (body === null) return { title, summary: actionLabel || undefined }
    const summaryParts = [actionLabel]
    const fields: AvenloKeyValueField[] = []
    if (actionLabel.length > 0) fields.push({ label: translateToolView(locale, 'companionBodyActionLabel'), value: actionLabel })
    if (!body.enabled) {
      const disabledText = translateToolView(locale, 'companionBodyDisabled')
      summaryParts.push(disabledText)
      fields.push({ label: translateToolView(locale, 'companionBodyPhysicalLabel'), value: disabledText })
    } else {
      if (body.mood !== undefined) {
        summaryParts.push(body.mood)
        fields.push({ label: translateToolView(locale, 'companionMoodLabel'), value: body.mood })
      }
      if (body.phase !== undefined) {
        summaryParts.push(body.phase)
        fields.push({ label: translateToolView(locale, 'companionBodyPhaseLabel'), value: body.phase })
      }
      if (body.physical !== undefined) fields.push({ label: translateToolView(locale, 'companionBodyPhysicalLabel'), value: body.physical })
      if (body.hormones !== undefined) fields.push({ label: translateToolView(locale, 'companionBodyHormonesLabel'), value: body.hormones })
      if (body.symptoms !== undefined) fields.push({ label: translateToolView(locale, 'companionBodySymptomsLabel'), value: body.symptoms })
    }
    return { title, summary: summaryParts.filter(Boolean).join(' · ') || undefined, fields }
  },
)

interface ParsedTodoEntry {
  readonly text: string
  readonly done: boolean
  readonly dueAt?: number | undefined
}

const TODO_LINE_RE = /^-\s+\[(x| )\]\s+(?:id=\S+\s+)?(?:updatedAt=\d+\s+)?(.+?)(?:\s+\|\s+dueAt=(\d+))?$/u

function parseTodoListText(rawText: string): readonly ParsedTodoEntry[] {
  const trimmed = rawText.trim()
  if (trimmed.length === 0 || trimmed === '暂无待办') return []
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) {
      return parsed.filter(isPlainRecord).map(item => ({
        text: strVal(item.text) ?? '',
        done: item.done === true,
        dueAt: numVal(item.dueAt),
      })).filter(item => item.text.length > 0)
    }
    if (isPlainRecord(parsed) && typeof parsed.text === 'string') {
      return [{ text: parsed.text.trim(), done: parsed.done === true, dueAt: numVal(parsed.dueAt) }]
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error
    }
  }
  const out: ParsedTodoEntry[] = []
  for (const rawLine of trimmed.split(/\r?\n/u)) {
    const match = TODO_LINE_RE.exec(rawLine.trim())
    if (match === null) continue
    const text = (match[2] ?? '').trim()
    if (text.length > 0) {
      out.push({ text, done: match[1] === 'x', dueAt: match[3] !== undefined ? Number(match[3]) : undefined })
    }
  }
  return out
}

/** Toolview card for `avenlo_companion_todo` rendering `✓`/`○` checklist with formatted local due dates. */
export const CompanionTodoToolView = createKeyValueToolView(
  <IconChecklistOutlineRegular size={16} />,
  ({ block, status, locale, rawText }) => {
    const title = translateToolView(locale, 'companionTodoTitle')
    const argAction = readToolArgString(block, 'action')
    const argText = readToolArgString(block, 'text')
    const argDone = readToolArgValue(block, 'done')
    const argDueAt = readToolArgValue(block, 'due_at', 'dueAt')
    if (status !== 'done') return { title, summary: argText !== undefined ? truncateInline(argText, 64) : undefined }
    const entries = parseTodoListText(rawText)
    let summary: string
    if (argAction === 'remove') {
      summary = translateToolView(locale, 'companionTodoRemoved')
    } else if (argAction === 'add') {
      const text = entries[0]?.text ?? argText
      const added = translateToolView(locale, 'companionTodoAdded')
      summary = text !== undefined ? `${added} · ${truncateInline(text, 56)}` : added
    } else if (argAction === 'update') {
      const doneFlag = entries[0]?.done === true || argDone === true
      const verb = translateToolView(locale, doneFlag ? 'companionTodoCompleted' : 'companionTodoUpdated')
      const text = entries[0]?.text ?? argText
      summary = text !== undefined ? `${verb} · ${truncateInline(text, 56)}` : verb
    } else if (entries.length === 0) {
      summary = translateToolView(locale, 'companionTodoEmpty')
    } else {
      summary = translateToolView(locale, 'companionTodoListSummary', {
        total: entries.length,
        pending: entries.filter(item => !item.done).length,
      })
    }
    let displayList: readonly ParsedTodoEntry[] = entries
    if (displayList.length === 0 && argText !== undefined) {
      displayList = [{ text: argText, done: argDone === true, dueAt: numVal(argDueAt) }]
    }
    const items: AvenloKeyValueListItem[] = displayList.slice(0, MAX_LIST_ITEMS).map((item) => {
      const dueStr = formatToolDate(item.dueAt, locale)
      return {
        title: `${item.done ? '✓' : '○'} ${item.text}`,
        meta: dueStr.length > 0 ? `${translateToolView(locale, 'companionTodoDueLabel')} ${dueStr}` : undefined,
        tone: item.done ? 'success' : 'neutral',
      }
    })
    return { title, summary, items }
  },
)

/** Wire tool name to component map for all 9 companion and 2 QQ toolviews. */
export const COMPANION_QQ_TOOLVIEW_MAP: Readonly<Record<string, ComponentType<AvenloToolViewProps>>> = {
  avenlo_companion_get: CompanionGetToolView,
  avenlo_companion_profile_set: CompanionProfileSetToolView,
  avenlo_companion_growth: CompanionGrowthToolView,
  avenlo_companion_mood: CompanionMoodToolView,
  avenlo_companion_vitals: CompanionVitalsToolView,
  avenlo_companion_posture: CompanionPostureToolView,
  avenlo_companion_life: CompanionLifeToolView,
  avenlo_companion_body: CompanionBodyToolView,
  avenlo_companion_todo: CompanionTodoToolView,
  avenlo_qq_list_contacts: QqListContactsToolView,
  avenlo_qq_send: QqSendToolView,
}

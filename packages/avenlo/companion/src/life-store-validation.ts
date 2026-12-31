/** `HomeLifeStore` 共享的纯校验与序列化解析辅助（零磁盘/数据库副作用）。 */
import { isDeepStrictEqual } from 'node:util'
import { isStudyPedagogyMode } from '@deepseek-ai/dsh-avenlo-contracts'
import type { GenerationExpected } from './generation.ts'
import {
  builtinLifeSource,
  calendarDate,
  defaultLifeSettings,
  normalizeDayPlanItems,
} from './life.ts'
import type { DayPlan, DiaryEntry, HomeSchedule, LifeCommand, LifeSettings, Review } from './life.ts'
import { isRecord, isTimestampMs, pickDefined } from './shared.ts'

export type LifeSource = {
  sessionId?: string
  turn?: number
  human: boolean
  autonomous?: boolean
  approvedOverwrite?: boolean
  verifiedNonIsolatedRoot?: boolean
  isolatedRoot?: boolean
  expected?: GenerationExpected
}

export function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('companion life: invalid object')
  return value
}
export function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('companion life: invalid string')
  return value
}
export function number(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('companion life: invalid number')
  return value
}
export function timestamp(value: unknown): number {
  if (!isTimestampMs(value)) throw new Error('companion life: invalid timestamp')
  return value
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('companion life: invalid array')
  return value
}
export function bounded(value: unknown, limit: number, field: string, empty = false): string {
  const result = string(value).trim()
  if ((!empty && result.length === 0) || Array.from(result).length > limit) throw new Error(`companion life: invalid ${field}`)
  return result
}
export function boundedExact(value: unknown, limit: number, field: string): string {
  const result = string(value)
  if (Array.from(result).length > limit) throw new Error(`companion life: invalid ${field}`)
  return result
}

export function sourceLabel(source: LifeSource): string {
  const candidate: unknown = source
  if (typeof candidate !== 'object' || candidate === null || !('human' in candidate) || typeof candidate.human !== 'boolean') {
    throw new Error('companion life: invalid source')
  }
  if (source.turn !== undefined && (!Number.isSafeInteger(source.turn) || source.turn < 0)) throw new Error('companion life: invalid turn')
  if (source.approvedOverwrite !== undefined && typeof source.approvedOverwrite !== 'boolean') throw new Error('companion life: invalid overwrite approval')
  if (source.autonomous !== undefined && typeof source.autonomous !== 'boolean') throw new Error('companion life: invalid autonomous source')
  if (source.human && (source.autonomous === true || source.verifiedNonIsolatedRoot === true || source.isolatedRoot === true)) {
    throw new Error('companion life: invalid autonomous source')
  }
  if (source.verifiedNonIsolatedRoot !== undefined && typeof source.verifiedNonIsolatedRoot !== 'boolean') {
    throw new Error('companion life: invalid verified root source')
  }
  if (source.isolatedRoot !== undefined && typeof source.isolatedRoot !== 'boolean') {
    throw new Error('companion life: invalid isolated root source')
  }
  if (source.verifiedNonIsolatedRoot === true && source.isolatedRoot === true) {
    throw new Error('companion life: conflicting root isolation flags')
  }
  if (source.human) return 'owner-ui'
  if (source.autonomous === true) {
    if (source.sessionId === undefined) return 'autonomous'
    if (typeof source.sessionId !== 'string' || !source.sessionId.trim() || Buffer.byteLength(source.sessionId) > 512) {
      throw new Error('companion life: root Session required')
    }
    if (source.sessionId === 'companion-role' || source.sessionId === 'owner-ui') throw new Error('companion life: reserved companion source')
    return source.sessionId.trim()
  }
  if (typeof source.sessionId !== 'string' || !source.sessionId.trim() || Buffer.byteLength(source.sessionId) > 512) {
    throw new Error('companion life: root Session required')
  }
  if (source.sessionId === 'companion-role') throw new Error('companion life: reserved companion source')
  return source.sessionId
}

export function isSharedRoleGeneration(source: LifeSource): boolean {
  return !source.human && source.approvedOverwrite === true
}

export function generationSource(source: LifeSource, command: LifeCommand): void {
  if (!source.human && source.approvedOverwrite === true && source.expected === undefined) {
    throw new Error('companion life: overwrite requires expected snapshot')
  }
  if (source.expected === undefined) return
  if (source.human || source.approvedOverwrite !== true || !['diary', 'review', 'dayplan', 'schedule'].includes(command.kind)) {
    throw new Error('companion life: invalid generation approval')
  }
}

export function checkGenerationExpected(source: LifeSource, actual: GenerationExpected): void {
  if (source.expected !== undefined && !isDeepStrictEqual(structuredClone(actual), source.expected)) {
    throw new Error('companion life: target changed since generation was requested')
  }
}

export const OPTIONAL_SETTING_KEYS = new Set([
  'autoScheduleEnabled',
  'autoScheduleSessionId',
  'teachingStyle',
  'studyMode',
  'proactiveEnabled',
  'proactiveVoiceEnabled',
  'proactiveVoiceHotkey',
  'proactiveDailyMaxTurns',
  'proactiveDailyMaxTokens',
])

export function validSettings(settings: LifeSettings): void {
  for (const key of ['moodEnabled', 'diaryEnabled', 'reviewEnabled', 'promiseEnabled', 'scheduleEnabled', 'dayplanEnabled'] as const) {
    if (typeof settings[key] !== 'boolean') throw new Error(`companion life: invalid ${key}`)
  }
  for (const [key, min, max] of [
    ['diaryHour', 0, 23], ['reviewWeeklyDay', 0, 6], ['reviewMonthlyDay', 1, 28],
    ['scheduleEvolveHours', 4, 168], ['dayplanHour', 0, 23],
  ] as const) {
    if (!Number.isInteger(settings[key]) || settings[key] < min || settings[key] > max) {
      throw new Error(`companion life: invalid ${key}`)
    }
  }
  for (const key of ['autoScheduleEnabled', 'proactiveEnabled', 'proactiveVoiceEnabled'] as const) {
    const val: unknown = settings[key]
    if (val !== undefined && typeof val !== 'boolean') throw new Error(`companion life: invalid ${key}`)
  }
  const autoSession: unknown = settings.autoScheduleSessionId
  if (autoSession !== undefined && autoSession !== null) {
    if (
      typeof autoSession !== 'string' || autoSession.trim().length === 0 || autoSession.trim() !== autoSession
      || Buffer.byteLength(autoSession) > 512 || autoSession === 'owner-ui' || autoSession === 'companion-role'
    ) {
      throw new Error('companion life: invalid autoScheduleSessionId')
    }
  }
  const teachingStyle: unknown = settings.teachingStyle
  if (
    teachingStyle !== undefined && teachingStyle !== 'balanced' && teachingStyle !== 'analogy-first'
    && teachingStyle !== 'hands-on-lab' && teachingStyle !== 'concise-direct'
  ) {
    throw new Error('companion life: invalid teachingStyle')
  }
  const studyMode: unknown = settings.studyMode
  if (studyMode !== undefined && !isStudyPedagogyMode(studyMode)) {
    throw /* plain-error: Validates persisted studyMode enum in companion life settings. */ new Error('companion life: invalid studyMode')
  }
  const hotkey: unknown = settings.proactiveVoiceHotkey
  if (hotkey !== undefined && (typeof hotkey !== 'string' || Array.from(hotkey).length > 64 || /[\x00-\x1f\x7f]/u.test(hotkey))) {
    throw new Error('companion life: invalid proactiveVoiceHotkey')
  }
  for (const [key, max] of [['proactiveDailyMaxTurns', 100], ['proactiveDailyMaxTokens', 500_000]] as const) {
    const val: unknown = settings[key]
    if (val !== undefined && (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > max)) {
      throw new Error(`companion life: invalid ${key}`)
    }
  }
}

export function parseSettings(value: unknown): LifeSettings {
  const raw = object(value), defaults = defaultLifeSettings()
  for (const key of Object.keys(defaults)) {
    if (key in raw && raw[key] === undefined) throw new Error('companion life: invalid settings')
  }
  for (const key of OPTIONAL_SETTING_KEYS) {
    if (key in raw && raw[key] === undefined) throw new Error('companion life: invalid settings')
  }
  const result = { ...defaults, ...raw }
  validSettings(result)
  return result
}

function parseReviewMeta(value: unknown): Review['meta'] {
  const result: Review['meta'] = Object.create(null) as Review['meta']
  for (const [key, entry] of Object.entries(object(value))) {
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') result[key] = entry
    else if (typeof entry === 'number' && Number.isFinite(entry)) result[key] = entry
    else throw new Error('companion life: invalid review metadata')
  }
  return result
}

function parseVisibility(value: unknown): { visibility?: 'companion-role' } {
  if (value === undefined) return {}
  if (value === 'companion-role') return { visibility: 'companion-role' }
  throw new Error('companion life: invalid visibility')
}

export function compareDiaryNewestFirst(a: DiaryEntry, b: DiaryEntry): number {
  return b.date.localeCompare(a.date) || b.createdAt - a.createdAt
}

export function summarizeDiarySnippet(rawText: string, maxChars = 120): string {
  const normalized = rawText.replace(/\s+/gu, ' ').trim()
  const chars = Array.from(normalized)
  return chars.length <= maxChars ? normalized : `${chars.slice(0, maxChars).join('')}…`
}

export function parseDiaryEntry(value: unknown): DiaryEntry {
  const entry = object(value), date = string(entry.date)
  calendarDate(date)
  return {
    ...entry, id: string(entry.id), date, text: string(entry.text),
    moodLabel: string(entry.moodLabel), source: string(entry.source), createdAt: timestamp(entry.createdAt),
    ...parseVisibility(entry.visibility),
  }
}

export function parseReviewEntry(index: string, value: unknown): Review {
  const item = object(value), kind = item.kind, key = string(item.key)
  if (kind !== 'daily' && kind !== 'weekly' && kind !== 'monthly') throw new Error('companion life: invalid review period')
  if (index !== `${kind}:${key}` || !(kind === 'daily' ? /^\d{4}-\d{2}-\d{2}$/ : kind === 'weekly' ? /^\d{4}-W\d{2}$/ : /^\d{4}-\d{2}$/).test(key)) {
    throw new Error('companion life: invalid review key')
  }
  if (kind === 'daily') calendarDate(key)
  return {
    ...item, kind, key, text: string(item.text), createdAt: timestamp(item.createdAt),
    ...parseVisibility(item.visibility), meta: parseReviewMeta(item.meta),
  }
}

export function validateBlocks(value: unknown): HomeSchedule['blocks'] {
  return array(value).map((entry) => {
    const block = object(entry), start = number(block.start), end = number(block.end), text = string(block.text)
    if (start < 0 || start >= 24 || end > 24 || end <= start || text.trim().length === 0 || Array.from(text).length > 200) {
      throw new Error('companion life: invalid schedule block')
    }
    return { ...block, start, end, text }
  })
}

export function validateSchedule(schedule: HomeSchedule): void {
  if (!Number.isFinite(schedule.wakeHour) || schedule.wakeHour < 0 || schedule.wakeHour >= 24
    || !Number.isFinite(schedule.sleepHour) || schedule.sleepHour < 0 || schedule.sleepHour > 24) {
    throw new Error('companion life: invalid schedule hour')
  }
  if (typeof schedule.note !== 'string' || Array.from(schedule.note).length > 200) throw new Error('companion life: invalid schedule note')
  validateBlocks(schedule.blocks)
  timestamp(schedule.evolvedAt); timestamp(schedule.updatedAt)
}

function parseSourceAndVisibility(raw: Record<string, unknown>): { source?: string; visibility?: 'companion-role' } {
  return {
    ...pickDefined({ source: raw.source === undefined ? undefined : string(raw.source) }),
    ...parseVisibility(raw.visibility),
  }
}

export function isCrossSourceOverwrite(
  previous: { readonly source?: string } | undefined,
  source: LifeSource,
  label: string,
  kind: 'schedule' | 'dayplan',
): boolean {
  const crossSource = previous !== undefined && !source.human && previous.source !== label
  const sharedOwner = previous?.source === builtinLifeSource || previous?.source === 'autonomous'
    || previous?.source === 'companion-role' || previous?.source === 'owner-ui'
  const canUpdateShared = sharedOwner && source.verifiedNonIsolatedRoot === true
  if (crossSource && previous.source !== builtinLifeSource && !canUpdateShared && source.approvedOverwrite !== true) {
    throw new Error(`companion life: ${kind} belongs to another source`)
  }
  return crossSource && !canUpdateShared
}

export function parseSchedule(value: unknown): HomeSchedule {
  const raw = object(value)
  const result: HomeSchedule = {
    ...raw, wakeHour: number(raw.wakeHour), sleepHour: number(raw.sleepHour), blocks: validateBlocks(raw.blocks),
    note: string(raw.note), evolvedAt: timestamp(raw.evolvedAt), updatedAt: timestamp(raw.updatedAt),
    ...parseSourceAndVisibility(raw),
  }
  validateSchedule(result)
  return result
}

export function parseDayPlan(value: unknown, expectedDate: string): DayPlan {
  const raw = object(value), date = string(raw.date)
  calendarDate(date)
  if (date !== expectedDate) throw new Error('companion life: dayplan date mismatch')
  const items = array(raw.items).map((entry) => {
    const item = object(entry)
    return {
      ...item, start: string(item.start), end: string(item.end), activity: string(item.activity),
      location: string(item.location), detail: string(item.detail), with: string(item.with),
    }
  })
  normalizeDayPlanItems(items)
  const changes = array(raw.changes).map((entry) => {
    const change = object(entry)
    return { ...change, at: string(change.at), note: string(change.note) }
  })
  return {
    ...raw, date, dayType: string(raw.dayType), hint: string(raw.hint), generatedAt: string(raw.generatedAt),
    changes, title: string(raw.title), mood: string(raw.mood), items,
    ...parseSourceAndVisibility(raw),
  }
}

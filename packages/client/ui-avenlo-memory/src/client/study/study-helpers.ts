/** Pure formatting, retention-band helpers, and review-modal adapter utilities for Study Workbench. */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  MemoryKind,
  MemoryMastery,
  MemoryRecord,
  StudyWorkbenchItem,
  StudyWorkbenchOverview,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import type { StudyPedagogyMode, StudySourceRef } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type { MemoryKey, NS } from '../locales.ts'
import type { MemoryDueStudyReviewItem } from '../types.ts'
import {
  extractStudyFileBasename,
  formatStudySourceRefLabel,
  hasStudyKnowledgeAnchor,
} from '../StudySourceAnchorButton.tsx'
import type { StudyWorkbenchKey, StudyWorkbenchTranslate } from './study-locales.ts'

/** 4-tier retention classification aligned with Host FSRS-6 overview buckets. */
export type StudyRetentionBand = 'critical' | 'fading' | 'consolidating' | 'strong'

/** Concept deck view tabs inside Study Workbench. */
export type StudyDeckTab = 'due' | 'all' | 'topics' | 'misconceptions'

type StudyItemWithOptionalBand = Omit<StudyWorkbenchItem, 'retentionBand'> & {
  readonly retentionBand?: StudyRetentionBand | undefined
}

const DAY_MS = 24 * 3_600_000

/** Locale keys for the 3 pedagogy mode pills. */
export const STUDY_MODE_KEYS: Readonly<Record<StudyPedagogyMode, StudyWorkbenchKey>> = {
  off: 'studyModeOff',
  'gentle-scaffold': 'studyModeGentle',
  'strict-socratic': 'studyModeStrict',
}

/** Locale keys for the 1-line description beneath each pedagogy mode. */
export const STUDY_MODE_DESC_KEYS: Readonly<Record<StudyPedagogyMode, StudyWorkbenchKey>> = {
  off: 'studyModeDescOff',
  'gentle-scaffold': 'studyModeDescGentle',
  'strict-socratic': 'studyModeDescStrict',
}

const REVIEW_MODAL_KEY_MAP: Readonly<Partial<Record<MemoryKey, StudyWorkbenchKey>>> = {
  close: 'close',
  studyReviewModalTitle: 'studyReviewModalTitle',
  studyReviewProgress: 'studyReviewProgress',
  studyReviewTopicFallback: 'studyReviewTopicFallback',
  studyReviewPromptHint: 'studyReviewPromptHint',
  studyReviewMaskedNotice: 'studyReviewMaskedNotice',
  studyReviewRevealBtn: 'studyReviewRevealBtn',
  studyReviewRatePrompt: 'studyReviewRatePrompt',
  studyReviewRateAgain: 'studyReviewRateAgain',
  studyReviewRateHard: 'studyReviewRateHard',
  studyReviewRateGood: 'studyReviewRateGood',
  studyReviewRateEasy: 'studyReviewRateEasy',
  studyReviewMasteredBadge: 'studyReviewMasteredBadge',
  studyReviewCompleteTitle: 'studyReviewCompleteTitle',
  studyReviewCompleteBody: 'studyReviewCompleteBody',
  studyReviewCompleteMastered: 'studyReviewCompleteMastered',
  studyReviewCompleteClose: 'studyReviewCompleteClose',
  studyReviewEmpty: 'studyReviewEmpty',
  studyReviewFailed: 'studyReviewFailed',
  studyReviewKindMistake: 'studyReviewKindMistake',
  studyReviewKindWeak: 'studyReviewKindWeak',
  studyReviewKindMisconception: 'studyReviewKindMisconception',
  studyReviewKindReviewedConcept: 'studyReviewKindReviewedConcept',
  studyReviewKindTemplate: 'studyReviewKindTemplate',
  studyReviewKindGoal: 'studyReviewKindGoal',
}

/**
 * Runtime shape check for `StudyWorkbenchOverview` replies.
 * @param value - Unknown RPC response payload.
 * @returns `true` when required counts, buckets, and item arrays are present.
 */
export function isStudyWorkbenchOverviewShape(value: unknown): value is StudyWorkbenchOverview {
  if (typeof value !== 'object' || value === null) return false
  const counts: unknown = Reflect.get(value, 'counts')
  const buckets: unknown = Reflect.get(value, 'buckets')
  const dueItems: unknown = Reflect.get(value, 'dueItems')
  const allItems: unknown = Reflect.get(value, 'allItems')
  return typeof counts === 'object' && counts !== null
    && typeof buckets === 'object' && buckets !== null
    && Array.isArray(dueItems)
    && Array.isArray(allItems)
}

/**
 * Read the Host-computed retention band from a study item, falling back cleanly when older mocks omit it.
 * @param item - Study workbench item returned by Host or fixture.
 * @returns One of the four retention bands.
 */
export function resolveRetentionBand(item: StudyItemWithOptionalBand): StudyRetentionBand {
  const band = item.retentionBand
  if (band !== undefined) return band
  if (item.urgency >= 0.25) return 'critical'
  if (item.mastery === 'mastered') return 'strong'
  if (item.mastery === 'reviewing') return 'consolidating'
  return 'fading'
}

/**
 * Map a retention band to its localized semantic status key.
 * @param band - Retention band identifier.
 * @returns Corresponding locale key.
 */
export function retentionBandKey(band: StudyRetentionBand): StudyWorkbenchKey {
  switch (band) {
    case 'critical':
      return 'masteryCritical'
    case 'fading':
      return 'masteryFading'
    case 'consolidating':
      return 'masteryConsolidating'
    case 'strong':
      return 'masteryStrong'
  }
}

/**
 * Map a study memory kind to its friendly localized key.
 * @param kind - Persisted memory kind.
 * @returns Corresponding locale key.
 */
export function studyKindKey(kind: MemoryKind): StudyWorkbenchKey {
  switch (kind) {
    case 'misconception':
      return 'kindMisconception'
    case 'mistake':
      return 'kindMistake'
    case 'weak_concept':
      return 'kindWeakConcept'
    case 'template':
      return 'kindTemplate'
    case 'study_goal':
      return 'kindStudyGoal'
    default:
      return 'kindReviewed'
  }
}

/**
 * Clamp a 0..1 retrievability ratio into an integer percentage.
 * @param retrievability - Recall probability in `[0, 1]`.
 * @returns Clamped integer percentage `0..100`.
 */
export function formatRetentionPercent(retrievability: number): number {
  if (!Number.isFinite(retrievability)) return 0
  return Math.round(Math.max(0, Math.min(1, retrievability)) * 100)
}

/**
 * Format an ISO `nextReviewAt` timestamp into a plain countdown phrase.
 * @param nextReviewAt - ISO timestamp string.
 * @param t - Study Workbench translator.
 * @param nowMs - Optional clock override for deterministic tests.
 * @returns Plain localized countdown string.
 */
export function formatNextReviewCountdown(
  nextReviewAt: string,
  t: StudyWorkbenchTranslate,
  nowMs = Date.now(),
): string {
  const dueMs = Date.parse(nextReviewAt)
  if (!Number.isFinite(dueMs)) return t('nextReviewToday')
  const deltaMs = dueMs - nowMs
  if (deltaMs <= 0) return t('nextReviewDue')
  if (deltaMs <= DAY_MS) return t('nextReviewToday')
  if (deltaMs <= DAY_MS * 2) return t('nextReviewTomorrow')
  return t('nextReviewInDays', { days: Math.ceil(deltaMs / DAY_MS) })
}

/**
 * Extract the readable filename segment from a POSIX or Windows path.
 * @param rawPath - Raw path string.
 * @returns Basename segment.
 */
export const extractFileBasename = extractStudyFileBasename

/**
 * Return true when `sourceRef` carries an actionable knowledge document reference.
 * @param sourceRef - Optional study source reference.
 * @returns `true` if `path`, `libraryId`, or `title` is present.
 */
export const hasKnowledgeAnchor = hasStudyKnowledgeAnchor

/**
 * Format a concise clickable source reference badge (e.g. `微积分.pdf P.12`).
 * @param sourceRef - Study source reference.
 * @param t - Study Workbench translator.
 * @returns Localized badge label.
 */
export function formatSourceBadge(sourceRef: StudySourceRef, t: StudyWorkbenchTranslate): string {
  return formatStudySourceRefLabel(sourceRef, {
    defaultName: t('sourceDefaultName'),
    formatPage: (name, page) => t('sourceDocBadgePage', { name, page }),
    formatLine: (name, line) => t('sourceDocBadgeLine', { name, line }),
  })
}

function normalizeMastery(raw: string): MemoryMastery {
  if (raw === 'weak' || raw === 'reviewing' || raw === 'mastered' || raw === 'resolved') return raw
  return 'weak'
}

/**
 * Project one `StudyWorkbenchItem` into the shape consumed by `StudyReviewModal`.
 * @param item - Study workbench item.
 * @returns Active-recall modal review item.
 */
export function studyItemToDueReviewItem(item: StudyWorkbenchItem): MemoryDueStudyReviewItem {
  const record: MemoryRecord = {
    id: item.id,
    factId: item.id,
    category: 'user_fact',
    domain: 'study',
    kind: item.kind,
    topic: item.topic,
    mastery: normalizeMastery(item.mastery),
    text: item.text,
    scope: { kind: 'global' },
    status: 'active',
    approvedBy: 'owner',
    createdAt: item.updatedAt,
    lastUsedAt: item.updatedAt,
    useCount: item.reps,
    source: {
      kind: 'owner-ui',
      operationId: 'study-workbench',
      detail: item.topic,
      nature: 'reported',
    },
    ...(item.errorTag === undefined ? {} : { errorTag: item.errorTag }),
    ...(item.sourceRef === undefined ? {} : { sourceRef: item.sourceRef }),
  }
  return { record, urgency: item.urgency }
}

/**
 * Case- and width-insensitive multi-term search across concept fields.
 * @param item - Study workbench item.
 * @param rawQuery - User search input.
 * @returns `true` when every whitespace-separated term matches.
 */
export function matchesStudySearch(item: StudyWorkbenchItem, rawQuery: string): boolean {
  const normalized = rawQuery.normalize('NFKC').toLocaleLowerCase().trim()
  if (normalized.length === 0) return true
  const terms = normalized.split(/\s+/u).filter(Boolean)
  const haystack = [
    item.topic,
    item.text,
    item.errorTag ?? '',
    item.sourceRef?.title ?? '',
    item.sourceRef?.path ?? '',
  ].join(' ').normalize('NFKC').toLocaleLowerCase()
  return terms.every(term => haystack.includes(term))
}

/**
 * Adapt the reactive `avenlo-study` translator to the narrow `avenlo-memory` keys used by `StudyReviewModal`.
 * @param t - Bound Study Workbench translator.
 * @returns Narrow translator compatible with `StudyReviewModal`.
 */
export function buildReviewModalTranslator(t: StudyWorkbenchTranslate): TranslateNS<typeof NS> {
  return ((key: string, params?: Record<string, string | number>) => {
    const mapped = REVIEW_MODAL_KEY_MAP[key as MemoryKey]
    return mapped === undefined ? key : t(mapped, params)
  }) as TranslateNS<typeof NS>
}

/**
 * Pure Markdown journal serializer for Avenlo companion diaries, reviews, promises,
 * and achieved relationship milestones. Emits clean UTF-8 Markdown suitable for
 * Obsidian, Notion, or local machine migration archives.
 */
import type {
  BodyOverview,
  DiaryEntry,
  LifeOverview,
  PromiseItem,
  Review,
} from '@deepseek-ai/dsh-avenlo-companion/types'
import { deriveLifeMilestones, reviewDay, type Translate } from './lifestyle-helpers.ts'
import { lifeEn, lifeZh } from './lifestyle-locales.ts'
import type { CompanionRelationshipMilestone } from './types.ts'

/** Minimal life snapshot slice required for companion journal Markdown export. */
export type CompanionJournalLifeSlice = Pick<LifeOverview, 'diary' | 'reviews' | 'promises'>

/** Localized dictionary used to format companion journal Markdown sections and badges. */
export interface CompanionJournalExportLabels {
  readonly title: string
  readonly exportedAt: string
  readonly empty: string
  readonly diariesSection: string
  readonly reviewsSection: string
  readonly promisesSection: string
  readonly milestonesSection: string
  readonly manual: string
  readonly due: string
  readonly reviewPeriods: Readonly<Record<Review['kind'], string>>
  readonly promiseStatuses: Readonly<Record<PromiseItem['status'], string>>
}

/** Optional configuration for {@link exportCompanionJournalToMarkdown}. */
export interface CompanionJournalExportOptions {
  /** Optional companion display name appended to the Markdown document heading. */
  readonly companionName?: string | undefined
  /** Explicit relationship milestones; only achieved entries are emitted. */
  readonly milestones?: readonly CompanionRelationshipMilestone[] | undefined
  /** Optional body overview used to derive milestones when explicit `milestones` are omitted. */
  readonly body?: BodyOverview | undefined
  /** Deterministic export timestamp for tests or snapshots; defaults to current UTC time. */
  readonly exportedAt?: string | Date | undefined
  /** Default locale dictionary when custom `labels` are omitted (`'zh'` or `'en'`). */
  readonly locale?: 'zh' | 'en' | undefined
  /** Optional caller-supplied localized label overrides (e.g. from `t(...)`). */
  readonly labels?: Partial<CompanionJournalExportLabels> | undefined
}

function resolveIsoTimestamp(input: Date | string | undefined): string {
  if (input instanceof Date) {
    return Number.isNaN(input.getTime()) ? new Date().toISOString() : input.toISOString()
  }
  if (typeof input === 'string' && input.trim() !== '' && !Number.isNaN(Date.parse(input))) {
    return input.trim()
  }
  return new Date().toISOString()
}

function formatEpochIsoDate(epochMs: number): string | undefined {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return undefined
  const date = new Date(epochMs)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10)
}

function mergeJournalLabels(
  base: CompanionJournalExportLabels,
  overrides?: Partial<CompanionJournalExportLabels>,
): CompanionJournalExportLabels {
  if (overrides === undefined) return base
  return {
    title: overrides.title ?? base.title,
    exportedAt: overrides.exportedAt ?? base.exportedAt,
    empty: overrides.empty ?? base.empty,
    diariesSection: overrides.diariesSection ?? base.diariesSection,
    reviewsSection: overrides.reviewsSection ?? base.reviewsSection,
    promisesSection: overrides.promisesSection ?? base.promisesSection,
    milestonesSection: overrides.milestonesSection ?? base.milestonesSection,
    manual: overrides.manual ?? base.manual,
    due: overrides.due ?? base.due,
    reviewPeriods: overrides.reviewPeriods === undefined
      ? base.reviewPeriods
      : { ...base.reviewPeriods, ...overrides.reviewPeriods },
    promiseStatuses: overrides.promiseStatuses === undefined
      ? base.promiseStatuses
      : { ...base.promiseStatuses, ...overrides.promiseStatuses },
  }
}

function sortDiariesChronologically(diaries: readonly DiaryEntry[]): readonly DiaryEntry[] {
  return [...diaries].sort(
    (left, right) =>
      left.date.localeCompare(right.date)
      || left.createdAt - right.createdAt
      || left.id.localeCompare(right.id),
  )
}

function sortReviewsChronologically(reviews: readonly Review[]): readonly Review[] {
  return [...reviews].sort((left, right) => {
    const leftDay = reviewDay(left.kind, left.key, left.key)
    const rightDay = reviewDay(right.kind, right.key, right.key)
    return (
      leftDay.localeCompare(rightDay)
      || left.createdAt - right.createdAt
      || left.kind.localeCompare(right.kind)
      || left.key.localeCompare(right.key)
    )
  })
}

function sortPromisesChronologically(promises: readonly PromiseItem[]): readonly PromiseItem[] {
  return [...promises].sort(
    (left, right) =>
      left.createdAt - right.createdAt
      || left.dueAt - right.dueAt
      || left.id.localeCompare(right.id),
  )
}

function formatListBody(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.includes('\n')) return trimmed
  return trimmed.replaceAll('\n', '\n  ')
}

/**
 * Resolve default locale-owned companion journal Markdown labels from the package dictionary.
 * @param locale - Target dictionary language (`'zh'` or `'en'`).
 * @returns Complete {@link CompanionJournalExportLabels} instance.
 */
export function defaultCompanionJournalExportLabels(
  locale: 'zh' | 'en' = 'zh',
): CompanionJournalExportLabels {
  const dict = locale === 'en' ? lifeEn : lifeZh
  return {
    title: dict.lifeJournalTitle,
    exportedAt: dict.lifeJournalExportedAt,
    empty: dict.lifeJournalEmpty,
    diariesSection: dict.lifeJournalDiariesSection,
    reviewsSection: dict.lifeJournalReviewsSection,
    promisesSection: dict.lifeJournalPromisesSection,
    milestonesSection: dict.lifeJournalMilestonesSection,
    manual: dict.lifeManual,
    due: dict.lifeJournalDue,
    reviewPeriods: {
      daily: dict.lifeDaily,
      weekly: dict.lifeWeekly,
      monthly: dict.lifeMonthly,
    },
    promiseStatuses: {
      pending: dict.lifePending,
      done: dict.lifeDone,
      missed: dict.lifeMissed,
    },
  }
}

/**
 * Build a Windows-safe Markdown journal filename (`avenlo-companion-journal-YYYY-MM-DD.md`).
 * @param now - Optional timestamp override.
 * @returns Sanitized `.md` filename without colons or invalid Windows path characters.
 */
export function buildCompanionJournalFilename(now?: Date | string): string {
  const iso = resolveIsoTimestamp(now)
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/u.exec(iso)
  const suffix = dateMatch?.[1] ?? 'backup'
  return `avenlo-companion-journal-${suffix}.md`
}

/**
 * Check whether the companion life snapshot contains any exportable diaries, reviews,
 * promises, or explicitly supplied achieved milestones.
 * @param life - Companion life slice containing diaries, reviews, and promises.
 * @param milestones - Optional explicit relationship milestones list.
 * @returns True when at least one exportable journal item exists.
 */
export function hasExportableCompanionJournal(
  life: CompanionJournalLifeSlice,
  milestones?: readonly CompanionRelationshipMilestone[],
): boolean {
  return (
    life.diary.length > 0
    || life.reviews.length > 0
    || life.promises.length > 0
    || (milestones !== undefined && milestones.some(item => item.achieved))
  )
}

/**
 * Export companion diaries, reviews, promises, and achieved milestones into clean UTF-8
 * Markdown suitable for Obsidian, Notion, or local archival.
 * @param life - Companion life snapshot containing diaries, reviews, and promises.
 * @param options - Optional milestones, body snapshot, timestamp, locale, and label overrides.
 * @returns Clean UTF-8 Markdown journal string.
 */
export function exportCompanionJournalToMarkdown(
  life: CompanionJournalLifeSlice,
  options?: CompanionJournalExportOptions,
): string {
  const locale = options?.locale ?? 'zh'
  const labels = mergeJournalLabels(defaultCompanionJournalExportLabels(locale), options?.labels)
  const exportedAtIso = resolveIsoTimestamp(options?.exportedAt)
  const dict = locale === 'en' ? lifeEn : lifeZh
  const localeTranslate: Translate = key => dict[key]

  const diaries = sortDiariesChronologically(life.diary)
  const reviews = sortReviewsChronologically(life.reviews)
  const promises = sortPromisesChronologically(life.promises)

  let achievedMilestones: readonly CompanionRelationshipMilestone[]
  if (options?.milestones !== undefined) {
    achievedMilestones = options.milestones.filter(item => item.achieved)
  } else if (
    diaries.length > 0
    || reviews.length > 0
    || promises.length > 0
    || (options?.body !== undefined && options.body.config.intimacy >= 60)
  ) {
    achievedMilestones = deriveLifeMilestones(life, options?.body, localeTranslate)
      .filter(item => item.achieved)
  } else {
    achievedMilestones = []
  }

  const companionName = options?.companionName?.trim() ?? ''
  const heading = companionName.length > 0 ? `${labels.title} · ${companionName}` : labels.title

  const lines: string[] = [
    `# ${heading}`,
    '',
    `- ${labels.exportedAt}: ${exportedAtIso}`,
  ]

  if (
    diaries.length === 0
    && reviews.length === 0
    && promises.length === 0
    && achievedMilestones.length === 0
  ) {
    lines.push('', labels.empty)
    return `${lines.join('\n')}\n`
  }

  if (diaries.length > 0) {
    lines.push('', `## ${labels.diariesSection} (${String(diaries.length)})`)
    for (const entry of diaries) {
      const mood = entry.moodLabel.trim()
      const metaParts = [entry.date]
      if (mood.length > 0) metaParts.push(mood)
      if (entry.source === 'manual' || entry.source === 'owner-ui') {
        metaParts.push(`[${labels.manual}]`)
      }
      lines.push('', `### ${metaParts.join(' · ')}`, '', entry.text.trim())
    }
  }

  if (reviews.length > 0) {
    lines.push('', `## ${labels.reviewsSection} (${String(reviews.length)})`)
    for (const item of reviews) {
      lines.push('', `### [${labels.reviewPeriods[item.kind]}] ${item.key}`, '', item.text.trim())
    }
  }

  if (promises.length > 0) {
    lines.push('', `## ${labels.promisesSection} (${String(promises.length)})`, '')
    for (const item of promises) {
      const checkbox = item.status === 'done' ? 'x' : ' '
      const dueDate = formatEpochIsoDate(item.dueAt)
      const dueSuffix = dueDate === undefined ? '' : ` · ${labels.due}: ${dueDate}`
      lines.push(
        `- [${checkbox}] **[${labels.promiseStatuses[item.status]}]** ${formatListBody(item.text)}${dueSuffix}`,
      )
    }
  }

  if (achievedMilestones.length > 0) {
    lines.push('', `## ${labels.milestonesSection} (${String(achievedMilestones.length)})`, '')
    for (const milestone of achievedMilestones) {
      const achievedDate = milestone.achievedAt === undefined
        ? undefined
        : formatEpochIsoDate(milestone.achievedAt)
      const dateSuffix = achievedDate === undefined ? '' : ` (${achievedDate})`
      lines.push(`- **${milestone.title}**${dateSuffix}: ${milestone.detail}`)
    }
  }

  return `${lines.join('\n').replace(/\n+$/u, '')}\n`
}

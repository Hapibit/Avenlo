/**
 * Pure Markdown backup serializer for Avenlo long-term memories.
 * Groups active/visible records by domain (`project`, `study`, `personal`) in clean UTF-8
 * Markdown suitable for local backup, Obsidian, or Notion import.
 */
import type {
  MemoryCategory,
  MemoryId,
  MemoryPreference,
  MemoryRecord,
  MemoryScope,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import { en, zh } from './locales.ts'

/** Canonical domain group buckets for exported long-term memory Markdown backups. */
export type MemoryExportDomain = 'project' | 'study' | 'personal'

/** Ordered domain sections emitted in the generated Markdown backup. */
export const MEMORY_EXPORT_DOMAIN_ORDER: readonly MemoryExportDomain[] = ['project', 'study', 'personal']

/** Localized copy dictionary used to format Markdown headings and metadata tags. */
export interface MemoryExportLabels {
  readonly title: string
  readonly exportedAt: string
  readonly total: string
  readonly empty: string
  readonly pinned: string
  readonly created: string
  readonly updated: string
  readonly domains: Readonly<Record<MemoryExportDomain, string>>
  readonly categories: Readonly<Record<MemoryCategory, string>>
  readonly scopes: Readonly<Record<MemoryScope['kind'], string>>
}

/** Optional configuration for {@link exportMemoriesToMarkdown}. */
export interface MemoryExportOptions {
  /** Optional preference records used to mark pinned memories by `factId`. */
  readonly preferences?: readonly MemoryPreference[] | undefined
  /** Optional explicit set or array of pinned `factId` values. */
  readonly pinnedFactIds?: ReadonlySet<MemoryId> | readonly MemoryId[] | undefined
  /** Include non-active records (`superseded`, `deleted`, `expired`, etc.) when true; defaults to false. */
  readonly includeInactive?: boolean | undefined
  /** Deterministic export timestamp for tests or snapshots; defaults to current UTC time. */
  readonly exportedAt?: string | Date | undefined
  /** Default locale dictionary when custom `labels` are omitted (`'zh'` or `'en'`). */
  readonly locale?: 'zh' | 'en' | undefined
  /** Optional caller-supplied localized label overrides (e.g. from `t(...)`). */
  readonly labels?: Partial<MemoryExportLabels> | undefined
}

/**
 * Resolve the canonical Markdown export bucket for a memory record.
 * Maps `'project'` -> `'project'`, `'study'` -> `'study'`, and `'daily'` or omitted domain -> `'personal'`.
 * @param record - Memory record containing an optional `domain` field.
 * @returns Canonical export group bucket.
 */
export function resolveMemoryExportDomain(record: Pick<MemoryRecord, 'domain'>): MemoryExportDomain {
  if (record.domain === 'project') return 'project'
  if (record.domain === 'study') return 'study'
  return 'personal'
}

/**
 * Resolve default locale-owned Markdown backup labels from the package dictionary.
 * @param locale - Target dictionary language (`'zh'` or `'en'`).
 * @returns Complete {@link MemoryExportLabels} instance.
 */
export function defaultMemoryExportLabels(locale: 'zh' | 'en' = 'zh'): MemoryExportLabels {
  const dict = locale === 'en' ? en : zh
  return {
    title: dict.memoryBackupTitle,
    exportedAt: dict.memoryBackupExportedAt,
    total: dict.memoryBackupTotal,
    empty: dict.memoryBackupEmpty,
    pinned: dict.pinMemory,
    created: dict.memoryBackupCreated,
    updated: dict.memoryBackupUpdated,
    domains: {
      project: dict.memoryBackupDomainProject,
      study: dict.memoryBackupDomainStudy,
      personal: dict.memoryBackupDomainPersonal,
    },
    categories: {
      user_fact: dict.user_fact,
      ai_background: dict.ai_background,
      shared_experience: dict.shared_experience,
    },
    scopes: {
      global: dict.global,
      workspace: dict.workspace,
      session: dict.session,
    },
  }
}

/**
 * Build a Windows-safe Markdown backup filename (`avenlo-memories-YYYY-MM-DD.md`).
 * @param now - Optional timestamp override.
 * @returns Sanitized `.md` backup filename without colons or invalid path characters.
 */
export function buildMemoryBackupFilename(now?: Date | string): string {
  const iso = resolveIsoTimestamp(now)
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/u.exec(iso)
  const suffix = dateMatch?.[1] ?? 'backup'
  return `avenlo-memories-${suffix}.md`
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

function formatIsoDate(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(trimmed)
  if (match?.[1] !== undefined) return match[1]
  const parsed = Date.parse(trimmed)
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10)
  }
  return trimmed
}

function buildPinnedSet(options?: MemoryExportOptions): ReadonlySet<MemoryId> {
  const pinned = new Set<MemoryId>()
  if (options?.preferences !== undefined) {
    for (const pref of options.preferences) {
      if (pref.pinned) pinned.add(pref.factId)
    }
  }
  if (options?.pinnedFactIds !== undefined) {
    for (const id of options.pinnedFactIds) {
      pinned.add(id)
    }
  }
  return pinned
}

function mergeLabels(base: MemoryExportLabels, overrides?: Partial<MemoryExportLabels>): MemoryExportLabels {
  if (overrides === undefined) return base
  return {
    title: overrides.title ?? base.title,
    exportedAt: overrides.exportedAt ?? base.exportedAt,
    total: overrides.total ?? base.total,
    empty: overrides.empty ?? base.empty,
    pinned: overrides.pinned ?? base.pinned,
    created: overrides.created ?? base.created,
    updated: overrides.updated ?? base.updated,
    domains: overrides.domains === undefined ? base.domains : { ...base.domains, ...overrides.domains },
    categories: overrides.categories === undefined ? base.categories : { ...base.categories, ...overrides.categories },
    scopes: overrides.scopes === undefined ? base.scopes : { ...base.scopes, ...overrides.scopes },
  }
}

function formatRecordEntry(
  record: MemoryRecord,
  isPinned: boolean,
  labels: MemoryExportLabels,
): string {
  const tags: string[] = []
  if (isPinned) {
    tags.push(`**[${labels.pinned}]**`)
  }
  tags.push(`\`[${labels.categories[record.category]}]\``)
  tags.push(`\`[${labels.scopes[record.scope.kind]}]\``)

  const createdDate = formatIsoDate(record.createdAt)
  const updatedDate = formatIsoDate(record.lastUsedAt)
  const dateParts: string[] = []
  if (createdDate !== undefined) {
    dateParts.push(`${labels.created}: ${createdDate}`)
  }
  if (updatedDate !== undefined && updatedDate !== createdDate) {
    dateParts.push(`${labels.updated}: ${updatedDate}`)
  }

  const headerParts = [tags.join(' '), ...(dateParts.length > 0 ? [dateParts.join(' · ')] : [])]
  const headerLine = `- ${headerParts.join(' · ')}`

  if (record.text.includes('\n')) {
    return `${headerLine}\n\n${record.text}\n`
  }
  return `${headerLine}\n  ${record.text}`
}

/**
 * Export active/visible long-term memory records into clean, domain-grouped UTF-8 Markdown
 * ready for local backup or direct import into Obsidian and Notion.
 * @param records - Memory records to export (inactive statuses are filtered out by default).
 * @param options - Optional pin metadata, timestamp, locale, and label overrides.
 * @returns Clean UTF-8 Markdown document string.
 */
export function exportMemoriesToMarkdown(
  records: readonly MemoryRecord[],
  options?: MemoryExportOptions,
): string {
  const labels = mergeLabels(defaultMemoryExportLabels(options?.locale ?? 'zh'), options?.labels)
  const exportedAtIso = resolveIsoTimestamp(options?.exportedAt)
  const pinnedSet = buildPinnedSet(options)
  const visible = options?.includeInactive === true
    ? [...records]
    : records.filter(record => record.status === 'active')

  const groups: Record<MemoryExportDomain, MemoryRecord[]> = {
    project: [],
    study: [],
    personal: [],
  }
  for (const record of visible) {
    groups[resolveMemoryExportDomain(record)].push(record)
  }

  const lines: string[] = [
    `# ${labels.title}`,
    '',
    `- ${labels.exportedAt}: ${exportedAtIso}`,
    `- ${labels.total}: ${String(visible.length)}`,
  ]

  if (visible.length === 0) {
    lines.push('', labels.empty)
    return `${lines.join('\n')}\n`
  }

  for (const domain of MEMORY_EXPORT_DOMAIN_ORDER) {
    const items = groups[domain]
    if (items.length === 0) continue

    const ordered = [
      ...items.filter(item => pinnedSet.has(item.factId)),
      ...items.filter(item => !pinnedSet.has(item.factId)),
    ]

    lines.push('', `## ${labels.domains[domain]} (${String(ordered.length)})`, '')
    for (const record of ordered) {
      lines.push(formatRecordEntry(record, pinnedSet.has(record.factId), labels))
    }
  }

  return `${lines.join('\n').replace(/\n+$/u, '')}\n`
}

/**
 * Pure Markdown & structured JSON backup serializer and safe bounded import parser
 * for Avenlo long-term memories.
 */
import { isPlainRecord } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {
  MemoryCategory,
  MemoryDomain,
  MemoryId,
  MemoryKind,
  MemoryPreference,
  MemoryRecord,
  MemoryScope,
} from '@deepseek-ai/dsh-avenlo-memory/types'
import { en, zh } from './locales.ts'

/** Canonical domain group buckets for exported long-term memory Markdown backups. */
export type MemoryExportDomain = 'project' | 'study' | 'personal'

/** Ordered domain sections emitted in the generated Markdown backup. */
export const MEMORY_EXPORT_DOMAIN_ORDER: readonly MemoryExportDomain[] = ['project', 'study', 'personal']

/** Current schema version emitted for structured long-term memory JSON backups. */
export const MEMORY_BACKUP_SCHEMA_VERSION = 2 as const

/** Hard UTF-8 byte ceiling (4 MiB) enforced before parsing an imported memory backup. */
export const MAX_MEMORY_BACKUP_BYTES = 4 * 1024 * 1024

/** Hard upper bound on items accepted from a single imported memory backup file (matches 2,000-record export ceiling). */
export const MAX_MEMORY_BACKUP_ITEMS = 2_000

/** Maximum sanitized character length accepted for one imported memory body. */
export const MAX_MEMORY_BACKUP_BODY_CHARS = 2000

/** Maximum UTF-8 byte length accepted for one imported memory body (matches Host 4096-byte invariant). */
export const MAX_MEMORY_BACKUP_BODY_BYTES = 4096

const MAX_MEMORY_BACKUP_TOPIC_CHARS = 128
const MAX_MEMORY_BACKUP_TOPIC_BYTES = 256
const MAX_MEMORY_BACKUP_TAGS = 16
const MAX_MEMORY_BACKUP_TAG_CHARS = 64
const MAX_MEMORY_BACKUP_TAG_BYTES = 128

const MAX_EXPORTED_AT_LENGTH = 64
const DATE_ONLY_EXPIRY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u
const UTF8_ENCODER = new TextEncoder()

/**
 * Normalize an optional memory expiration input into a strict ISO timestamp.
 * Date-only strings (`YYYY-MM-DD`) are normalized to local end-of-day (`23:59:59.999`) ISO;
 * blank inputs normalize to `undefined`; impossible calendar dates remain untouched so strict ISO validation rejects them.
 * @param raw - Raw user or backup expiration input.
 * @returns Normalized ISO timestamp string or `undefined`.
 */
export function normalizeMemoryExpiryInput(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const match = DATE_ONLY_EXPIRY_RE.exec(trimmed)
  if (match !== null) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const localEnd = new Date(year, month - 1, day, 23, 59, 59, 999)
    if (
      localEnd.getFullYear() !== year
      || localEnd.getMonth() !== month - 1
      || localEnd.getDate() !== day
    ) {
      return trimmed
    }
    return localEnd.toISOString()
  }
  return trimmed
}

const VALID_MEMORY_KINDS: Readonly<Record<MemoryKind, MemoryKind>> = {
  feedback: 'feedback',
  profile: 'profile',
  promise: 'promise',
  life: 'life',
  decision: 'decision',
  convention: 'convention',
  pitfall: 'pitfall',
  experience: 'experience',
  mistake: 'mistake',
  weak_concept: 'weak_concept',
  misconception: 'misconception',
  reviewed_concept: 'reviewed_concept',
  template: 'template',
  study_goal: 'study_goal',
  reference: 'reference',
}

const MEMORY_KIND_LIST: readonly MemoryKind[] = Object.values(VALID_MEMORY_KINDS)

/** Single portable memory record stored inside a structured JSON backup (`v1` or `v2`). */
export interface MemoryJsonBackupItem {
  readonly body: string
  readonly category: MemoryCategory
  readonly domain: MemoryDomain
  readonly kind?: MemoryKind | undefined
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly scopeKind: MemoryScope['kind']
  readonly pinned: boolean
  readonly expiresAt?: string | undefined
  readonly createdAt: string
  readonly updatedAt: string
}

/** Deterministic version 1 structured JSON backup envelope for long-term memories. */
export interface MemoryJsonBackupV1 {
  readonly schemaVersion: 1
  readonly exportedAt: string
  readonly items: readonly MemoryJsonBackupItem[]
}

/** Deterministic version 2 structured JSON backup envelope preserving rich memory metadata. */
export interface MemoryJsonBackupV2 {
  readonly schemaVersion: 2
  readonly exportedAt: string
  readonly items: readonly MemoryJsonBackupItem[]
}

/** Union of all supported structured JSON backup envelope versions (`v1` and `v2`). */
export type MemoryJsonBackup = MemoryJsonBackupV1 | MemoryJsonBackupV2

/** Optional configuration for {@link exportMemoriesToJson}. */
export interface MemoryJsonBackupOptions {
  /** Optional preference records used to mark pinned memories by `factId`. */
  readonly preferences?: readonly MemoryPreference[] | undefined
  /** Optional explicit set or array of pinned `factId` values. */
  readonly pinnedFactIds?: ReadonlySet<MemoryId> | readonly MemoryId[] | undefined
  /** Include non-active records (`superseded`, `deleted`, `expired`, etc.) when true; defaults to false. */
  readonly includeInactive?: boolean | undefined
  /** Deterministic export timestamp for tests or snapshots; defaults to current UTC time. */
  readonly exportedAt?: string | Date | undefined
}

/** Sanitized memory candidate extracted from an untrusted structured JSON backup file. */
export interface ImportedMemoryCandidate {
  readonly body: string
  readonly category: MemoryCategory
  readonly domain: MemoryDomain
  readonly kind?: MemoryKind | undefined
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly scopeKind: MemoryScope['kind']
  readonly pinned: boolean
  readonly expiresAt?: string | undefined
  readonly createdAt?: string | undefined
  readonly updatedAt?: string | undefined
}

/** Explicit reason why an imported candidate cannot be written into its original scope safely. */
export type MemoryImportScopeSkipReason = 'missing-workspace-context' | 'missing-session-context'

/** Discriminated resolution result for an imported memory candidate's target scope. */
export type ImportedMemoryScopeResolution =
  | { readonly ok: true; readonly scopeKind: MemoryScope['kind'] }
  | { readonly ok: false; readonly reason: MemoryImportScopeSkipReason }

/** Active binding context used when resolving portable backup scopes on import. */
export interface MemoryImportScopeContext {
  /**
   * Whether the current view is owner-scoped (`true` when omitted so direct calls remain fail-closed).
   * In session views (`owner: false`), the Host resolves and fail-closes session and workspace targets.
   */
  readonly owner?: boolean | undefined
  /** Active workspace ID bound to the current view; `undefined` when no workspace is bound. */
  readonly activeWorkspaceId?: Extract<MemoryScope, { kind: 'workspace' }>['workspaceId'] | undefined
  /** Active session ID bound to the current view; `undefined` when no session is bound. */
  readonly activeSessionId?: Extract<MemoryScope, { kind: 'session' }>['sessionId'] | undefined
}

/** Explicit error codes returned when validating an untrusted memory JSON backup payload. */
export type MemoryBackupParseErrorCode =
  | 'too-large'
  | 'invalid-json'
  | 'unsupported-version'
  | 'invalid-items'
  | 'too-many-items'

/** Discriminated parse result returned by {@link parseMemoryBackupJson}. */
export type MemoryBackupParseResult =
  | {
    readonly ok: true
    readonly exportedAt?: string | undefined
    readonly items: readonly ImportedMemoryCandidate[]
    readonly skippedCount: number
  }
  | {
    readonly ok: false
    readonly errorCode: MemoryBackupParseErrorCode
  }

/** Partitioned result returned by {@link deduplicateImportedMemories}. */
export interface MemoryImportDeduplicationResult {
  /** Non-duplicate candidates eligible for user-confirmed import. */
  readonly unique: readonly ImportedMemoryCandidate[]
  /** Candidates skipped because an active memory or earlier entry in the batch already matches. */
  readonly duplicates: readonly ImportedMemoryCandidate[]
}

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

/**
 * Build a Windows-safe structured JSON backup filename (`avenlo-memories-YYYY-MM-DD.json`).
 * @param now - Optional timestamp override.
 * @returns Sanitized `.json` backup filename without colons or invalid path characters.
 */
export function buildMemoryJsonBackupFilename(now?: Date | string): string {
  const iso = resolveIsoTimestamp(now)
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/u.exec(iso)
  const suffix = dateMatch?.[1] ?? 'backup'
  return `avenlo-memories-${suffix}.json`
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

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength
}

function truncateUtf8Safe(value: string, maxChars: number, maxBytes: number): string {
  if (maxChars <= 0 || maxBytes <= 0) return ''
  let chars = 0
  let bytes = 0
  let out = ''
  for (const ch of value) {
    const nextChars = chars + ch.length
    const nextBytes = bytes + utf8ByteLength(ch)
    if (nextChars > maxChars || nextBytes > maxBytes) break
    out += ch
    chars = nextChars
    bytes = nextBytes
  }
  return out
}

function containsControlChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function sanitizeInlineMetadataText(raw: string): string {
  const normalizedNewlines = raw.replace(/\r\n?/gu, ' ')
  let result = ''
  for (const ch of normalizedNewlines) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\n' || ch === '\t') {
      result += ' '
    } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue
    } else {
      result += ch
    }
  }
  return result.replace(/\s+/gu, ' ').trim()
}

function sanitizeImportedBody(raw: string): string {
  const normalizedNewlines = raw.replace(/\r\n?/gu, '\n')
  let result = ''
  for (const ch of normalizedNewlines) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\n') {
      result += '\n'
    } else if (ch === '\t') {
      result += ' '
    } else if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue
    } else {
      result += ch
    }
  }
  return result.trim()
}

function parseOptionalTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (
    trimmed.length === 0
    || trimmed.length > MAX_EXPORTED_AT_LENGTH
    || containsControlChars(trimmed)
    || Number.isNaN(Date.parse(trimmed))
  ) {
    return undefined
  }
  return trimmed
}

function parseOptionalExpiresAt(
  value: unknown,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'string') return { ok: false }
  const trimmed = value.trim()
  if (trimmed.length === 0) return { ok: true, value: undefined }
  if (trimmed.length > MAX_EXPORTED_AT_LENGTH || containsControlChars(trimmed)) {
    return { ok: false }
  }
  const normalized = normalizeMemoryExpiryInput(trimmed)
  if (normalized === undefined) return { ok: true, value: undefined }
  const parsedMs = Date.parse(normalized)
  if (!Number.isFinite(parsedMs) || new Date(normalized).toISOString() !== normalized) {
    return { ok: false }
  }
  return { ok: true, value: normalized }
}

function resolveCanonicalMemoryDomain(domain: MemoryDomain | undefined): MemoryDomain {
  if (domain === 'project' || domain === 'study') return domain
  return 'daily'
}

function parseMemoryCategory(value: unknown): MemoryCategory | undefined {
  if (value === 'user_fact' || value === 'ai_background' || value === 'shared_experience') {
    return value
  }
  return undefined
}

function parseMemoryDomain(value: unknown): MemoryDomain | undefined {
  if (value === undefined) return 'daily'
  if (value === 'daily' || value === 'project' || value === 'study') return value
  if (value === 'personal') return 'daily'
  return undefined
}

function parseOptionalMemoryKind(
  value: unknown,
): { readonly ok: true; readonly value: MemoryKind | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'string') return { ok: false }
  for (const kind of MEMORY_KIND_LIST) {
    if (kind === value) {
      return { ok: true, value: kind }
    }
  }
  return { ok: false }
}

function parseOptionalTopic(
  value: unknown,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (typeof value !== 'string') return { ok: false }
  const clean = sanitizeInlineMetadataText(value)
  if (clean.length === 0) return { ok: true, value: undefined }
  if (clean.length > MAX_MEMORY_BACKUP_TOPIC_CHARS || utf8ByteLength(clean) > MAX_MEMORY_BACKUP_TOPIC_BYTES) {
    return { ok: false }
  }
  return { ok: true, value: clean }
}

function parseOptionalTags(
  value: unknown,
): { readonly ok: true; readonly value: readonly string[] | undefined } | { readonly ok: false } {
  if (value === undefined) return { ok: true, value: undefined }
  if (!Array.isArray(value)) return { ok: false }
  const seen = new Set<string>()
  const tags: string[] = []
  for (const rawTag of value) {
    if (typeof rawTag !== 'string') return { ok: false }
    const clean = sanitizeInlineMetadataText(rawTag)
    if (clean.length === 0) continue
    if (clean.length > MAX_MEMORY_BACKUP_TAG_CHARS || utf8ByteLength(clean) > MAX_MEMORY_BACKUP_TAG_BYTES) {
      return { ok: false }
    }
    if (seen.has(clean)) continue
    if (tags.length >= MAX_MEMORY_BACKUP_TAGS) return { ok: false }
    seen.add(clean)
    tags.push(clean)
  }
  return { ok: true, value: tags.length > 0 ? tags : undefined }
}

function sanitizeExportTopic(topic: string | undefined): string | undefined {
  if (topic === undefined) return undefined
  const clean = truncateUtf8Safe(
    sanitizeInlineMetadataText(topic),
    MAX_MEMORY_BACKUP_TOPIC_CHARS,
    MAX_MEMORY_BACKUP_TOPIC_BYTES,
  ).trim()
  return clean.length > 0 ? clean : undefined
}

function sanitizeExportTags(tags: readonly string[] | undefined): readonly string[] | undefined {
  if (tags === undefined || tags.length === 0) return undefined
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const rawTag of tags) {
    const clean = truncateUtf8Safe(
      sanitizeInlineMetadataText(rawTag),
      MAX_MEMORY_BACKUP_TAG_CHARS,
      MAX_MEMORY_BACKUP_TAG_BYTES,
    ).trim()
    if (clean.length === 0 || seen.has(clean)) continue
    seen.add(clean)
    normalized.push(clean)
    if (normalized.length >= MAX_MEMORY_BACKUP_TAGS) break
  }
  return normalized.length > 0 ? normalized : undefined
}

function isSupportedSchemaVersion(value: unknown): value is 1 | 2 {
  return value === 1 || value === 2
}

function parseMemoryScopeKind(value: unknown): MemoryScope['kind'] | undefined {
  if (value === undefined) return 'global'
  if (value === 'global' || value === 'workspace' || value === 'session') return value
  return undefined
}

function normalizeMemoryDedupKey(text: string): string {
  return text.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

/**
 * Resolve the target scope for an imported memory candidate without silently escalating
 * `workspace`- or `session`-scoped entries into `global` when no matching target is bound.
 * Defaults `owner` to `true` so direct calls without explicit bindings remain fail-closed;
 * session views (`owner: false`) forward `workspace` and `session` scopes to the Host, which
 * binds the active session and fails closed if the session has no workspace.
 * @param candidate - Parsed backup candidate specifying its portable `scopeKind`.
 * @param context - View ownership and active workspace/session binding context.
 * @returns Either the safe target `scopeKind` or an explicit skip reason.
 */
export function resolveImportedMemoryScope(
  candidate: Pick<ImportedMemoryCandidate, 'scopeKind'>,
  context: MemoryImportScopeContext,
): ImportedMemoryScopeResolution {
  if (candidate.scopeKind === 'global') {
    return { ok: true, scopeKind: 'global' }
  }
  const isOwnerView = context.owner ?? true
  if (candidate.scopeKind === 'workspace') {
    if (!isOwnerView || (context.activeWorkspaceId !== undefined && context.activeWorkspaceId.trim() !== '')) {
      return { ok: true, scopeKind: 'workspace' }
    }
    return { ok: false, reason: 'missing-workspace-context' }
  }
  if (!isOwnerView || (context.activeSessionId !== undefined && context.activeSessionId.trim() !== '')) {
    return { ok: true, scopeKind: 'session' }
  }
  return { ok: false, reason: 'missing-session-context' }
}

/**
 * Export active long-term memory records into deterministic schema-v2 structured JSON
 * suitable for cross-machine migration and safe draft import.
 * Private session IDs and workspace IDs are excluded; portable `scopeKind` and rich metadata
 * (`domain`, `kind`, `topic`, `tags`, `pinned`) are preserved losslessly.
 * @param records - Memory records to export (inactive statuses are filtered out by default).
 * @param options - Optional pin metadata, inactive flag, and deterministic timestamp override.
 * @returns Pretty-formatted UTF-8 JSON string representing {@link MemoryJsonBackupV2}.
 */
export function exportMemoriesToJson(
  records: readonly MemoryRecord[],
  options?: MemoryJsonBackupOptions,
): string {
  const exportedAt = resolveIsoTimestamp(options?.exportedAt)
  const pinnedSet = buildPinnedSet(options)
  const visible = options?.includeInactive === true
    ? [...records]
    : records.filter(record => record.status === 'active')

  const items: MemoryJsonBackupItem[] = visible
    .map((record): MemoryJsonBackupItem => {
      const kindParsed = parseOptionalMemoryKind(record.kind)
      const kind = kindParsed.ok ? kindParsed.value : undefined
      const topic = sanitizeExportTopic(record.topic)
      const tags = sanitizeExportTags(record.tags)
      const expiresAtParsed = parseOptionalExpiresAt(record.expiresAt)
      const expiresAt = expiresAtParsed.ok ? expiresAtParsed.value : undefined
      return {
        body: record.text,
        category: record.category,
        domain: resolveCanonicalMemoryDomain(record.domain),
        ...(kind === undefined ? {} : { kind }),
        ...(topic === undefined ? {} : { topic }),
        ...(tags === undefined ? {} : { tags }),
        scopeKind: record.scope.kind,
        pinned: pinnedSet.has(record.factId),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        createdAt: record.createdAt,
        updatedAt: record.lastUsedAt || record.createdAt,
      }
    })
    .sort((left, right) =>
      Number(right.pinned) - Number(left.pinned)
      || left.createdAt.localeCompare(right.createdAt)
      || left.body.localeCompare(right.body)
      || left.category.localeCompare(right.category)
      || left.domain.localeCompare(right.domain)
      || left.scopeKind.localeCompare(right.scopeKind)
      || (left.kind ?? '').localeCompare(right.kind ?? '')
      || (left.topic ?? '').localeCompare(right.topic ?? ''),
    )

  const payload: MemoryJsonBackupV2 = {
    schemaVersion: MEMORY_BACKUP_SCHEMA_VERSION,
    exportedAt,
    items,
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

/**
 * Strictly validate, bound, and sanitize an untrusted structured memory JSON backup string.
 * Supports both legacy `schemaVersion: 1` and rich-metadata `schemaVersion: 2` envelopes.
 * Enforces UTF-8 byte ceiling ({@link MAX_MEMORY_BACKUP_BYTES}), schema version, item count cap
 * ({@link MAX_MEMORY_BACKUP_ITEMS}), body length/byte limits, and enum/metadata validation while
 * skipping malformed individual entries with an explicit `skippedCount`.
 * @param rawText - Untrusted UTF-8 JSON text loaded from a user-selected backup file.
 * @returns Discriminated union yielding either sanitized import candidates or an explicit error code.
 */
export function parseMemoryBackupJson(rawText: string): MemoryBackupParseResult {
  if (typeof rawText !== 'string') {
    return { ok: false, errorCode: 'invalid-json' }
  }
  if (utf8ByteLength(rawText) > MAX_MEMORY_BACKUP_BYTES) {
    return { ok: false, errorCode: 'too-large' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, errorCode: 'invalid-json' }
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, errorCode: 'invalid-json' }
  }

  if (!isSupportedSchemaVersion(parsed.schemaVersion)) {
    return { ok: false, errorCode: 'unsupported-version' }
  }

  let exportedAt: string | undefined
  if (parsed.exportedAt !== undefined) {
    const validExportedAt = parseOptionalTimestamp(parsed.exportedAt)
    if (validExportedAt === undefined) {
      return { ok: false, errorCode: 'invalid-json' }
    }
    exportedAt = validExportedAt
  }

  if (!Array.isArray(parsed.items)) {
    return { ok: false, errorCode: 'invalid-items' }
  }
  if (parsed.items.length > MAX_MEMORY_BACKUP_ITEMS) {
    return { ok: false, errorCode: 'too-many-items' }
  }

  const items: ImportedMemoryCandidate[] = []
  let skippedCount = 0

  for (const rawItem of parsed.items) {
    if (!isPlainRecord(rawItem) || typeof rawItem.body !== 'string') {
      skippedCount += 1
      continue
    }

    const body = sanitizeImportedBody(rawItem.body)
    if (
      body.length === 0
      || body.length > MAX_MEMORY_BACKUP_BODY_CHARS
      || utf8ByteLength(body) > MAX_MEMORY_BACKUP_BODY_BYTES
    ) {
      skippedCount += 1
      continue
    }

    const category = parseMemoryCategory(rawItem.category)
    const domain = parseMemoryDomain(rawItem.domain)
    const scopeKind = parseMemoryScopeKind(rawItem.scopeKind)
    const kindParsed = parseOptionalMemoryKind(rawItem.kind)
    const topicParsed = parseOptionalTopic(rawItem.topic)
    const tagsParsed = parseOptionalTags(rawItem.tags)
    const expiresAtParsed = parseOptionalExpiresAt(rawItem.expiresAt)
    if (
      category === undefined
      || domain === undefined
      || scopeKind === undefined
      || !kindParsed.ok
      || !topicParsed.ok
      || !tagsParsed.ok
      || !expiresAtParsed.ok
      || (rawItem.pinned !== undefined && typeof rawItem.pinned !== 'boolean')
    ) {
      skippedCount += 1
      continue
    }

    const createdAt = parseOptionalTimestamp(rawItem.createdAt)
    const updatedAt = parseOptionalTimestamp(rawItem.updatedAt)

    items.push({
      body,
      category,
      domain,
      ...(kindParsed.value === undefined ? {} : { kind: kindParsed.value }),
      ...(topicParsed.value === undefined ? {} : { topic: topicParsed.value }),
      ...(tagsParsed.value === undefined ? {} : { tags: tagsParsed.value }),
      scopeKind,
      pinned: rawItem.pinned === true,
      ...(expiresAtParsed.value === undefined ? {} : { expiresAt: expiresAtParsed.value }),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    })
  }

  return {
    ok: true,
    ...(exportedAt === undefined ? {} : { exportedAt }),
    items,
    skippedCount,
  }
}

/**
 * Deduplicate parsed backup candidates against existing active memories and earlier candidates
 * within the same import batch using NFKC + whitespace-normalized case-insensitive comparison.
 * Inactive existing records (`deleted`, `superseded`, `expired`, etc.) do not block re-import.
 * @param candidates - Sanitized candidates returned by {@link parseMemoryBackupJson}.
 * @param existingRecords - Current memory records to compare against (only `active` entries match).
 * @returns Partitioned `unique` entries to import and `duplicates` skipped.
 */
export function deduplicateImportedMemories(
  candidates: readonly ImportedMemoryCandidate[],
  existingRecords: readonly Pick<MemoryRecord, 'text' | 'status'>[],
): MemoryImportDeduplicationResult {
  const seen = new Set<string>()
  for (const record of existingRecords) {
    if (record.status === 'active') {
      seen.add(normalizeMemoryDedupKey(record.text))
    }
  }

  const unique: ImportedMemoryCandidate[] = []
  const duplicates: ImportedMemoryCandidate[] = []

  for (const candidate of candidates) {
    const key = normalizeMemoryDedupKey(candidate.body)
    if (seen.has(key)) {
      duplicates.push(candidate)
    } else {
      seen.add(key)
      unique.push(candidate)
    }
  }

  return { unique, duplicates }
}

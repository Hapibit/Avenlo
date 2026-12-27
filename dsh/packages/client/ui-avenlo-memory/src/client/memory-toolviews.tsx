/** Polished `tool.call.toolview` cards for the 7 extended memory tools. */
import { memo, useMemo, type ComponentType } from 'react'
import {
  IconChecklistOutlineRegular,
  IconDatabaseOutlineRegular,
  IconGoalOutlineRegular,
  IconListPenOutlineRegular,
  IconPackageAddOutlineRegular,
  IconQuoteOutlineRegular,
  IconSkillOutlineRegular,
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
  detectToolViewLocale,
  extractToolErrorMessage,
  formatCategoryLabel,
  formatDomainLabel,
  formatScopeLabel,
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
} from './toolview-locales.ts'

const MAX_DISPLAY_ITEMS = 12

function parseResultJson(block: ToolBlockLike, status: AvenloToolStatus): Record<string, unknown> | null {
  if (status !== 'done') return null
  const text = extractFirstTextContent(block.content)
  if (text.length === 0) return null
  return parseToolJsonObject(text)
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function formatHealthGrade(grade: unknown, locale: ToolViewLocale): string {
  if (grade === 'healthy') return translateToolView(locale, 'healthGradeHealthy')
  if (grade === 'attention') return translateToolView(locale, 'healthGradeAttention')
  if (grade === 'rot_risk') return translateToolView(locale, 'healthGradeRotRisk')
  return ''
}

function formatFsrsRating(rating: unknown, locale: ToolViewLocale): string {
  const num = typeof rating === 'string' ? Number(rating) : rating
  if (num === 1) return translateToolView(locale, 'ratingAgain')
  if (num === 2) return translateToolView(locale, 'ratingHard')
  if (num === 3) return translateToolView(locale, 'ratingGood')
  if (num === 4) return translateToolView(locale, 'ratingEasy')
  return ''
}

function formatMasteryLabel(mastery: unknown, locale: ToolViewLocale): string {
  if (mastery === 'weak') return translateToolView(locale, 'masteryWeak')
  if (mastery === 'reviewing') return translateToolView(locale, 'masteryReviewing')
  if (mastery === 'mastered') return translateToolView(locale, 'masteryMastered')
  if (mastery === 'resolved') return translateToolView(locale, 'masteryResolved')
  return ''
}

function errorForStatus(
  status: AvenloToolStatus,
  block: ToolBlockLike,
  locale: ToolViewLocale,
): string | undefined {
  if (status !== 'error' && status !== 'stopped') return undefined
  const key = status === 'stopped' ? 'stoppedDetailFallback' : 'errorDetailFallback'
  return extractToolErrorMessage(block, translateToolView(locale, key))
}

/**
 * Toolview card for `avenlo_memory_index`: summarizes active memory count, health score, and domain topic buckets.
 * @param props - Atomic tool call props.
 * @returns Memoized key-value card without raw JSON dumps.
 */
export const MemoryIndexToolView = memo(function MemoryIndexToolView(props: AvenloToolViewProps) {
  const disclosure = useSafeToolDisclosure(props.useDisclosure)
  const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
  const status = resolveBaseToolStatus(props.phase, props.block)
  const parsed = useMemo(() => parseResultJson(props.block, status), [props.block, status])
  const argDomain = useMemo(() => readToolArgString(props.block, 'domain'), [props.block])

  const domainLabel = formatDomainLabel(argDomain, locale)
  const errorText = errorForStatus(status, props.block, locale)
  const statusLabel = lifecycleStatusLabel(locale, status)

  const activeCount = parsed !== null ? readFiniteNumber(parsed.activeCount) : undefined
  const rawBuckets = parsed !== null && Array.isArray(parsed.buckets) ? parsed.buckets : []
  const bucketCount = (parsed !== null ? readFiniteNumber(parsed.bucketCount) : undefined) ?? rawBuckets.length
  const healthObj = parsed !== null && isPlainRecord(parsed.health) ? parsed.health : undefined
  const healthScore = healthObj !== undefined ? readFiniteNumber(healthObj.score) : undefined
  const healthGrade = healthObj !== undefined ? formatHealthGrade(healthObj.grade, locale) : ''

  let summary: string | undefined
  if (status === 'done' && parsed !== null) {
    if ((activeCount ?? 0) === 0 && bucketCount === 0) {
      summary = translateToolView(locale, 'memoryIndexEmpty')
    } else if (healthScore !== undefined) {
      summary = translateToolView(locale, 'memoryIndexSummaryHealth', {
        active: activeCount ?? 0,
        buckets: bucketCount,
        score: Math.round(healthScore),
      })
    } else {
      summary = translateToolView(locale, 'memoryIndexSummary', {
        active: activeCount ?? 0,
        buckets: bucketCount,
      })
    }
  } else if (domainLabel.length > 0) {
    summary = domainLabel
  }

  const fields: AvenloKeyValueField[] = []
  const items: AvenloKeyValueListItem[] = []
  let note: string | undefined

  if (status === 'done' && parsed !== null) {
    if (activeCount !== undefined) {
      fields.push({ label: translateToolView(locale, 'memoryIndexActiveLabel'), value: String(activeCount), mono: true })
    }
    fields.push({ label: translateToolView(locale, 'memoryIndexBucketsLabel'), value: String(bucketCount), mono: true })
    if (healthScore !== undefined) {
      const scoreText = healthGrade.length > 0 ? `${String(Math.round(healthScore))}% · ${healthGrade}` : `${String(Math.round(healthScore))}%`
      fields.push({ label: translateToolView(locale, 'memoryIndexHealthLabel'), value: scoreText })
    }
    if (domainLabel.length > 0) {
      fields.push({ label: translateToolView(locale, 'memoryDomainLabel'), value: domainLabel })
    }

    for (const entry of rawBuckets.slice(0, MAX_DISPLAY_ITEMS)) {
      if (!isPlainRecord(entry)) continue
      const bucketName = readNonEmptyString(entry.bucket)
      if (bucketName === undefined) continue
      const count = readFiniteNumber(entry.count) ?? 0
      const entryDomain = formatDomainLabel(entry.domain, locale)
      const hint = readNonEmptyString(entry.hint)
      items.push({
        title: bucketName,
        meta: entryDomain.length > 0
          ? translateToolView(locale, 'memoryIndexBucketMeta', { domain: entryDomain, count })
          : String(count),
        detail: hint !== undefined ? truncateInline(hint, 96) : undefined,
      })
    }
    if (rawBuckets.length > MAX_DISPLAY_ITEMS) {
      note = translateToolView(locale, 'memoryIndexMoreBuckets', { count: rawBuckets.length - MAX_DISPLAY_ITEMS })
    }
  }

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={<IconDatabaseOutlineRegular size={16} />}
      title={translateToolView(locale, 'memoryIndexTitle')}
      summary={summary}
      status={status}
      statusLabel={statusLabel}
      fields={fields}
      items={items}
      note={note}
      errorText={errorText}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={props.inspect}
      inspectLabel={translateToolView(locale, 'inspectCall')}
    />
  )
})

/**
 * Toolview card for `avenlo_memory_draft`: displays draft status pill and truncated memory preview without internal jargon.
 * @param props - Atomic tool call props.
 * @returns Memoized key-value card.
 */
export const MemoryDraftToolView = memo(function MemoryDraftToolView(props: AvenloToolViewProps) {
  const disclosure = useSafeToolDisclosure(props.useDisclosure)
  const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
  const baseStatus = resolveBaseToolStatus(props.phase, props.block)
  const parsed = useMemo(() => parseResultJson(props.block, baseStatus), [props.block, baseStatus])

  const argText = useMemo(() => readToolArgString(props.block, 'text'), [props.block])
  const argCategory = useMemo(() => readToolArgString(props.block, 'category'), [props.block])
  const argDetail = useMemo(() => readToolArgString(props.block, 'detail'), [props.block])

  const nestedDraft = parsed !== null && isPlainRecord(parsed.draft) ? parsed.draft : undefined
  const nestedRecord = parsed !== null && isPlainRecord(parsed.record) ? parsed.record : undefined
  const effectiveText = readNonEmptyString(nestedDraft?.text) ?? readNonEmptyString(nestedRecord?.text) ?? argText ?? ''
  const categoryLabel = formatCategoryLabel(nestedDraft?.category ?? nestedRecord?.category ?? argCategory, locale)
  const scopeLabel = formatScopeLabel(nestedDraft?.scope ?? nestedRecord?.scope, locale)

  let status: AvenloToolStatus = baseStatus
  let statusLabel = lifecycleStatusLabel(locale, baseStatus)
  if (baseStatus === 'done' && parsed !== null) {
    if (parsed.cancelled === true || parsed.state === 'cancelled') {
      status = 'stopped'
      statusLabel = translateToolView(locale, 'statusCancelled')
    } else if (parsed.state === 'active') {
      statusLabel = translateToolView(locale, 'statusActive')
    } else {
      statusLabel = translateToolView(locale, 'memoryDraftPending')
    }
  }

  const fields: AvenloKeyValueField[] = []
  if (effectiveText.length > 0) {
    fields.push({ label: translateToolView(locale, 'memoryContentLabel'), value: effectiveText })
  }
  if (categoryLabel.length > 0) {
    fields.push({ label: translateToolView(locale, 'memoryCategoryLabel'), value: categoryLabel })
  }
  if (scopeLabel.length > 0) {
    fields.push({ label: translateToolView(locale, 'memoryScopeLabel'), value: scopeLabel })
  }
  if (argDetail !== undefined) {
    fields.push({ label: translateToolView(locale, 'memoryReasonLabel'), value: truncateInline(argDetail, 160) })
  }

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={<IconListPenOutlineRegular size={16} />}
      title={translateToolView(locale, 'memoryDraftTitle')}
      summary={effectiveText.length > 0 ? truncateInline(effectiveText, 72) : undefined}
      status={status}
      statusLabel={statusLabel}
      fields={baseStatus === 'done' ? fields : undefined}
      errorText={errorForStatus(baseStatus, props.block, locale)}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={props.inspect}
      inspectLabel={translateToolView(locale, 'inspectCall')}
    />
  )
})

function readCountFromField(parsed: Record<string, unknown>, ...keys: readonly string[]): number {
  for (const key of keys) {
    const val = parsed[key]
    if (Array.isArray(val)) return val.length
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return 0
}

/**
 * Toolview card for `avenlo_memory_review`: summarizes approved/rejected draft counts and readable per-item status without UUID dumps.
 * @param props - Atomic tool call props.
 * @returns Memoized key-value card.
 */
export const MemoryReviewToolView = memo(function MemoryReviewToolView(props: AvenloToolViewProps) {
  const disclosure = useSafeToolDisclosure(props.useDisclosure)
  const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
  const status = resolveBaseToolStatus(props.phase, props.block)
  const parsed = useMemo(() => parseResultJson(props.block, status), [props.block, status])
  const requestedIds = useMemo(() => {
    const raw = readToolArgValue(props.block, 'ids')
    return Array.isArray(raw) ? raw.length : 0
  }, [props.block])

  const approvedCount = parsed !== null ? readCountFromField(parsed, 'approve', 'approved') : 0
  const rejectedCount = parsed !== null ? readCountFromField(parsed, 'reject', 'rejected') : 0
  const keptCount = parsed !== null
    ? Math.max(readCountFromField(parsed, 'kept', 'pending'), Math.max(0, requestedIds - approvedCount - rejectedCount))
    : 0

  let summary: string | undefined
  if (status === 'preparing' || status === 'running') {
    if (requestedIds > 0) summary = translateToolView(locale, 'memoryReviewPreparing', { count: requestedIds })
  } else if (status === 'done' && parsed !== null) {
    if (approvedCount === 0 && rejectedCount === 0 && keptCount === 0) {
      summary = translateToolView(locale, 'memoryReviewNoChange')
    } else if (keptCount > 0) {
      summary = translateToolView(locale, 'memoryReviewSummaryKept', {
        approved: approvedCount,
        rejected: rejectedCount,
        kept: keptCount,
      })
    } else {
      summary = translateToolView(locale, 'memoryReviewSummary', {
        approved: approvedCount,
        rejected: rejectedCount,
      })
    }
  }

  const fields: AvenloKeyValueField[] = []
  const items: AvenloKeyValueListItem[] = []
  if (status === 'done' && parsed !== null) {
    fields.push({ label: translateToolView(locale, 'memoryReviewApprovedLabel'), value: String(approvedCount), mono: true })
    fields.push({ label: translateToolView(locale, 'memoryReviewRejectedLabel'), value: String(rejectedCount), mono: true })
    if (keptCount > 0) {
      fields.push({ label: translateToolView(locale, 'memoryReviewKeptLabel'), value: String(keptCount), mono: true })
    }
    let rawItems: unknown[] = []
    if (Array.isArray(parsed.items)) rawItems = parsed.items
    else if (Array.isArray(parsed.records)) rawItems = parsed.records
    for (const entry of rawItems.slice(0, MAX_DISPLAY_ITEMS)) {
      if (!isPlainRecord(entry)) continue
      const text = readNonEmptyString(entry.text)
      if (text === undefined) continue
      const decision = readNonEmptyString(entry.status) ?? readNonEmptyString(entry.decision)
      const isApproved = decision === 'approved' || decision === 'approve' || decision === 'active'
      const isRejected = decision === 'rejected' || decision === 'reject'
      let meta = translateToolView(locale, 'memoryReviewKeptLabel')
      let tone: AvenloKeyValueListItem['tone'] = 'neutral'
      if (isApproved) {
        meta = translateToolView(locale, 'memoryReviewApprovedLabel')
        tone = 'success'
      } else if (isRejected) {
        meta = translateToolView(locale, 'memoryReviewRejectedLabel')
        tone = 'warn'
      }
      items.push({ title: truncateInline(text, 96), meta, tone })
    }
  }

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={<IconChecklistOutlineRegular size={16} />}
      title={translateToolView(locale, 'memoryReviewTitle')}
      summary={summary}
      status={status}
      statusLabel={lifecycleStatusLabel(locale, status)}
      fields={fields}
      items={items}
      errorText={errorForStatus(status, props.block, locale)}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={props.inspect}
      inspectLabel={translateToolView(locale, 'inspectCall')}
    />
  )
})

/**
 * Toolview card for `avenlo_recent_note`: shows a 1-line note summary and localized scope without internal flags.
 * @param props - Atomic tool call props.
 * @returns Memoized key-value card.
 */
export const RecentNoteToolView = memo(function RecentNoteToolView(props: AvenloToolViewProps) {
  const disclosure = useSafeToolDisclosure(props.useDisclosure)
  const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
  const baseStatus = resolveBaseToolStatus(props.phase, props.block)
  const parsed = useMemo(() => parseResultJson(props.block, baseStatus), [props.block, baseStatus])

  const argText = useMemo(() => readToolArgString(props.block, 'text'), [props.block])
  const argSharing = useMemo(() => readToolArgString(props.block, 'sharing'), [props.block])
  const argDetail = useMemo(() => readToolArgString(props.block, 'detail'), [props.block])

  const sharingRaw = (parsed !== null ? readNonEmptyString(parsed.sharing) : undefined) ?? argSharing
  const scopeLabel = sharingRaw === 'shared'
    ? translateToolView(locale, 'recentNoteShared')
    : translateToolView(locale, 'recentNoteSession')

  let status: AvenloToolStatus = baseStatus
  let statusLabel = lifecycleStatusLabel(locale, baseStatus)
  if (baseStatus === 'done' && parsed !== null) {
    if (parsed.cancelled === true) {
      status = 'stopped'
      statusLabel = translateToolView(locale, 'statusCancelled')
    } else {
      statusLabel = scopeLabel
    }
  }

  const fields: AvenloKeyValueField[] = []
  if (baseStatus === 'done') {
    fields.push({ label: translateToolView(locale, 'memoryScopeLabel'), value: scopeLabel })
    if (argText !== undefined) {
      fields.push({ label: translateToolView(locale, 'memoryContentLabel'), value: argText })
    }
    if (argDetail !== undefined) {
      fields.push({ label: translateToolView(locale, 'memoryReasonLabel'), value: truncateInline(argDetail, 160) })
    }
  }

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={<IconQuoteOutlineRegular size={16} />}
      title={translateToolView(locale, 'recentNoteTitle')}
      summary={argText !== undefined ? truncateInline(argText, 72) : undefined}
      status={status}
      statusLabel={statusLabel}
      fields={fields}
      errorText={errorForStatus(baseStatus, props.block, locale)}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={props.inspect}
      inspectLabel={translateToolView(locale, 'inspectCall')}
    />
  )
})

/**
 * Toolview card for `avenlo_memory_study_review`: renders localized FSRS rating, formatted next review date, and mastery status.
 * @param props - Atomic tool call props.
 * @returns Memoized key-value card with zero raw UUIDs or ISO timestamps.
 */
export const StudyReviewToolView = memo(function StudyReviewToolView(props: AvenloToolViewProps) {
  const disclosure = useSafeToolDisclosure(props.useDisclosure)
  const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
  const status = resolveBaseToolStatus(props.phase, props.block)
  const parsed = useMemo(() => parseResultJson(props.block, status), [props.block, status])
  const argRating = useMemo(() => readToolArgValue(props.block, 'rating'), [props.block])

  const ratingLabel = formatFsrsRating(argRating, locale)
  const masteryLabel = parsed !== null ? formatMasteryLabel(parsed.mastery, locale) : ''
  const nextReview = parsed !== null ? formatToolDate(parsed.nextReviewAt, locale, true) : ''
  const promoted = parsed?.promotedToMastered === true
  const stabilityDays = parsed !== null ? readFiniteNumber(parsed.stabilityDays) : undefined
  const reps = parsed !== null ? readFiniteNumber(parsed.reps) : undefined

  let summary: string | undefined
  if (ratingLabel.length > 0 && nextReview.length > 0) {
    summary = translateToolView(locale, 'studyReviewSummaryNext', { rating: ratingLabel, next: nextReview })
  } else if (ratingLabel.length > 0) {
    summary = translateToolView(locale, 'studyReviewSummary', { rating: ratingLabel })
  } else if (masteryLabel.length > 0) {
    summary = masteryLabel
  }

  let statusLabel = lifecycleStatusLabel(locale, status)
  if (status === 'done') {
    if (promoted) {
      statusLabel = translateToolView(locale, 'studyReviewPromoted')
    } else if (masteryLabel.length > 0) {
      statusLabel = masteryLabel
    }
  }

  const fields: AvenloKeyValueField[] = []
  if (status === 'done') {
    if (ratingLabel.length > 0) {
      fields.push({ label: translateToolView(locale, 'studyReviewRatingLabel'), value: ratingLabel })
    }
    if (masteryLabel.length > 0) {
      fields.push({ label: translateToolView(locale, 'studyReviewMasteryLabel'), value: masteryLabel })
    }
    if (nextReview.length > 0) {
      fields.push({ label: translateToolView(locale, 'studyReviewNextLabel'), value: nextReview })
    }
    if (stabilityDays !== undefined) {
      const rounded = Math.round(stabilityDays * 10) / 10
      fields.push({ label: translateToolView(locale, 'studyReviewStabilityLabel'), value: translateToolView(locale, 'studyReviewDays', { days: rounded }) })
    }
    if (reps !== undefined) {
      fields.push({ label: translateToolView(locale, 'studyReviewRepsLabel'), value: translateToolView(locale, 'studyReviewRepsValue', { count: reps }) })
    }
  }

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={<IconGoalOutlineRegular size={16} />}
      title={translateToolView(locale, 'studyReviewTitle')}
      summary={summary}
      status={status}
      statusLabel={statusLabel}
      fields={fields}
      errorText={errorForStatus(status, props.block, locale)}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={props.inspect}
      inspectLabel={translateToolView(locale, 'inspectCall')}
    />
  )
})

/**
 * Toolview card for `avenlo_memory_experience`: lists experience candidates or summarizes remembered experience without internal IDs.
 * @param props - Atomic tool call props.
 * @returns Memoized key-value card.
 */
export const MemoryExperienceToolView = memo(function MemoryExperienceToolView(props: AvenloToolViewProps) {
  const disclosure = useSafeToolDisclosure(props.useDisclosure)
  const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
  const baseStatus = resolveBaseToolStatus(props.phase, props.block)
  const parsed = useMemo(() => parseResultJson(props.block, baseStatus), [props.block, baseStatus])

  const action = useMemo(() => readToolArgString(props.block, 'action'), [props.block])
  const argCategory = useMemo(() => readToolArgString(props.block, 'category'), [props.block])
  const argScope = useMemo(() => readToolArgString(props.block, 'scope'), [props.block])

  const isList = action === 'list' || (action === undefined && Array.isArray(parsed?.candidates))
  const title = translateToolView(locale, isList ? 'experienceListTitle' : 'experienceRememberTitle')

  let status: AvenloToolStatus = baseStatus
  let statusLabel = lifecycleStatusLabel(locale, baseStatus)
  let summary: string | undefined
  const fields: AvenloKeyValueField[] = []
  const items: AvenloKeyValueListItem[] = []

  if (baseStatus === 'done' && parsed !== null) {
    if (isList) {
      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : []
      summary = candidates.length === 0
        ? translateToolView(locale, 'experienceCandidatesEmpty')
        : translateToolView(locale, 'experienceCandidatesCount', { count: candidates.length })
      for (const candidate of candidates.slice(0, MAX_DISPLAY_ITEMS)) {
        if (!isPlainRecord(candidate)) continue
        const text = readNonEmptyString(candidate.text)
        if (text === undefined) continue
        const allowsShared = candidate.allowsShared === true
        items.push({
          title: truncateInline(text, 96),
          meta: translateToolView(locale, allowsShared ? 'experienceAllowsShared' : 'experienceAssistantOnly'),
          tone: allowsShared ? 'success' : 'neutral',
        })
      }
    } else {
      if (parsed.cancelled === true || parsed.state === 'cancelled') {
        status = 'stopped'
        statusLabel = translateToolView(locale, 'statusCancelled')
      } else if (parsed.state === 'draft') {
        statusLabel = translateToolView(locale, 'statusDraft')
      }
      let nested: Record<string, unknown> | undefined
      if (isPlainRecord(parsed.record)) nested = parsed.record
      else if (isPlainRecord(parsed.draft)) nested = parsed.draft
      const text = readNonEmptyString(nested?.text) ?? readNonEmptyString(parsed.text)
      const categoryLabel = formatCategoryLabel(nested?.category ?? argCategory, locale)
      const scopeLabel = formatScopeLabel(nested?.scope ?? argScope, locale)
      if (text !== undefined) summary = truncateInline(text, 72)
      else if (categoryLabel.length > 0) summary = categoryLabel
      if (text !== undefined) {
        fields.push({ label: translateToolView(locale, 'memoryContentLabel'), value: text })
      }
      if (categoryLabel.length > 0) {
        fields.push({ label: translateToolView(locale, 'memoryCategoryLabel'), value: categoryLabel })
      }
      if (scopeLabel.length > 0) {
        fields.push({ label: translateToolView(locale, 'memoryScopeLabel'), value: scopeLabel })
      }
    }
  } else if (!isList) {
    const categoryLabel = formatCategoryLabel(argCategory, locale)
    if (categoryLabel.length > 0) summary = categoryLabel
  }

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={<IconSkillOutlineRegular size={16} />}
      title={title}
      summary={summary}
      status={status}
      statusLabel={statusLabel}
      fields={fields}
      items={items}
      errorText={errorForStatus(baseStatus, props.block, locale)}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={props.inspect}
      inspectLabel={translateToolView(locale, 'inspectCall')}
    />
  )
})

/**
 * Toolview card for `avenlo_memory_propose`: shows proposal text, domain, and category without exposing internal IDs or trust tiers.
 * @param props - Atomic tool call props.
 * @returns Memoized key-value card.
 */
export const MemoryProposeToolView = memo(function MemoryProposeToolView(props: AvenloToolViewProps) {
  const disclosure = useSafeToolDisclosure(props.useDisclosure)
  const locale = useMemo(() => detectToolViewLocale(props.t('close')), [props.t])
  const status = resolveBaseToolStatus(props.phase, props.block)
  const parsed = useMemo(() => parseResultJson(props.block, status), [props.block, status])

  const argText = useMemo(() => readToolArgString(props.block, 'text'), [props.block])
  const argCategory = useMemo(() => readToolArgString(props.block, 'category'), [props.block])
  const argDomain = useMemo(() => readToolArgString(props.block, 'domain'), [props.block])
  const argTopic = useMemo(() => readToolArgString(props.block, 'topic'), [props.block])
  const argEvidence = useMemo(() => {
    const refs = readToolArgValue(props.block, 'evidence_refs', 'evidenceRefs')
    return Array.isArray(refs) ? refs.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : []
  }, [props.block])

  const domainLabel = formatDomainLabel(argDomain ?? 'project', locale)
  const categoryLabel = formatCategoryLabel(argCategory ?? 'user_fact', locale)
  let statusLabel = lifecycleStatusLabel(locale, status)
  if (status === 'done' && parsed?.queued === true) {
    statusLabel = translateToolView(locale, 'statusQueued')
  }

  const fields: AvenloKeyValueField[] = []
  if (status === 'done') {
    if (argText !== undefined) {
      fields.push({ label: translateToolView(locale, 'memoryContentLabel'), value: argText })
    }
    if (domainLabel.length > 0) {
      fields.push({ label: translateToolView(locale, 'memoryDomainLabel'), value: domainLabel })
    }
    if (categoryLabel.length > 0) {
      fields.push({ label: translateToolView(locale, 'memoryCategoryLabel'), value: categoryLabel })
    }
    if (argTopic !== undefined) {
      fields.push({ label: translateToolView(locale, 'memoryTopicLabel'), value: argTopic })
    }
    if (argEvidence.length > 0) {
      fields.push({
        label: translateToolView(locale, 'proposeEvidenceLabel'),
        value: translateToolView(locale, 'proposeEvidenceCount', { count: argEvidence.length }),
      })
    }
  }

  return (
    <AvenloKeyValueCard
      toolName={props.toolName}
      icon={<IconPackageAddOutlineRegular size={16} />}
      title={translateToolView(locale, 'proposeTitle')}
      summary={argText !== undefined ? truncateInline(argText, 72) : undefined}
      status={status}
      statusLabel={statusLabel}
      fields={fields}
      errorText={errorForStatus(status, props.block, locale)}
      open={disclosure.expanded}
      onToggle={disclosure.toggle}
      inspect={props.inspect}
      inspectLabel={translateToolView(locale, 'inspectCall')}
    />
  )
})

/** Wire tool name to component map for the 7 extended memory toolviews. */
export const MEMORY_TOOLVIEW_MAP: Readonly<Record<string, ComponentType<AvenloToolViewProps>>> = {
  avenlo_memory_index: MemoryIndexToolView,
  avenlo_memory_draft: MemoryDraftToolView,
  avenlo_memory_review: MemoryReviewToolView,
  avenlo_recent_note: RecentNoteToolView,
  avenlo_memory_study_review: StudyReviewToolView,
  avenlo_memory_experience: MemoryExperienceToolView,
  avenlo_memory_propose: MemoryProposeToolView,
}

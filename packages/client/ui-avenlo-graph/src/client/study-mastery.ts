/**
 * Pure study-mastery classification, formatting, knowledge deep-link payload builders,
 * and active-recall / variant-practice prompt builders shared by `GraphNodeView` and `GraphInspector`.
 */
import type { GraphSourceRef, MemoryGraphNodeMeta } from '@deepseek-ai/dsh-avenlo-graph/types'
import {
  CLIENT_STUDY_FIELD_LIMITS,
  sanitizeClientStudySourceRef,
  sliceClientUtf16Safe,
  type StudyOpenKnowledgeDetail,
  type StudyPromptEventDetail,
  type StudySourceRef,
} from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { formatSourceRef } from './graph-sources.ts'
import type { GraphKey } from './locales.ts'

/** Visual and semantic tier for an FSRS-tracked study concept node. */
export type StudyMasteryTier = 'error' | 'review' | 'consolidating' | 'solid'

/** Derived non-color-only mastery badge summary for a graph node. */
export interface StudyMasterySummary {
  readonly tier: StudyMasteryTier
  readonly retentionPct?: number | undefined
  readonly errorTag?: string | undefined
}

/** Localized getters needed to format a study mastery badge and its accessible `aria-label`. */
export interface StudyMasteryCopyGetters {
  readonly studyMasteryError: () => string
  readonly studyMasteryReview: () => string
  readonly studyMasteryConsolidating: () => string
  readonly studyMasterySolid: () => string
  readonly studyMasteryAria: () => string
  readonly studyMasteryAriaWithError: () => string
  readonly studyMasteryAriaNoPct: () => string
  readonly studyMasteryAriaErrorNoPct: () => string
}

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value))
const clampUrgency = (value: number): number => Math.min(2, Math.max(0, value))

function interpolate(template: string, params: Readonly<Record<string, string>>): string {
  return template.replace(/\{([^{}]+)\}/gu, (token, key: string) => (
    Object.hasOwn(params, key) ? (params[key] ?? token) : token
  ))
}

/**
 * Classify `node.memoryMeta` into a restrained study mastery tier (`error` / `review` / `consolidating` / `solid`),
 * or return `undefined` when the node carries no study mastery/FSRS/error metadata.
 */
export function resolveStudyMasterySummary(
  meta: MemoryGraphNodeMeta | undefined,
): StudyMasterySummary | undefined {
  if (meta === undefined) return undefined
  const errorTag = meta.errorTag?.trim() || undefined
  const mastery = meta.mastery?.trim().toLowerCase() || undefined
  const retrievability = typeof meta.fsrsRetrievability === 'number' && Number.isFinite(meta.fsrsRetrievability)
    ? clampUnit(meta.fsrsRetrievability)
    : undefined
  const urgency = typeof meta.fsrsUrgency === 'number' && Number.isFinite(meta.fsrsUrgency)
    ? clampUrgency(meta.fsrsUrgency)
    : undefined
  const retentionPct = retrievability === undefined ? undefined : Math.round(retrievability * 100)

  if (errorTag !== undefined) {
    return { tier: 'error', retentionPct, errorTag }
  }
  if (mastery === 'weak') {
    return { tier: 'review', retentionPct }
  }
  if (retrievability !== undefined && retrievability < 0.65) {
    return { tier: 'review', retentionPct }
  }
  if (urgency !== undefined && urgency >= 0.35) {
    return { tier: 'review', retentionPct }
  }
  if (retrievability !== undefined && retrievability < 0.85) {
    return { tier: 'consolidating', retentionPct }
  }
  if (mastery === 'reviewing' || mastery === 'learning') {
    return { tier: 'consolidating', retentionPct }
  }
  if (mastery === 'mastered' || (retrievability !== undefined && retrievability >= 0.85)) {
    return { tier: 'solid', retentionPct }
  }
  return undefined
}

/** Resolve the localized short status word for a {@link StudyMasteryTier}. */
export function studyMasteryStatusText(tier: StudyMasteryTier, copy: StudyMasteryCopyGetters): string {
  switch (tier) {
    case 'error': return copy.studyMasteryError()
    case 'review': return copy.studyMasteryReview()
    case 'consolidating': return copy.studyMasteryConsolidating()
    case 'solid': return copy.studyMasterySolid()
  }
}

/** Build the localized screen-reader `aria-label` describing mastery tier, optional errorTag, and retention %. */
export function formatStudyMasteryAria(summary: StudyMasterySummary, copy: StudyMasteryCopyGetters): string {
  const status = studyMasteryStatusText(summary.tier, copy)
  if (summary.errorTag !== undefined && summary.retentionPct !== undefined) {
    return interpolate(copy.studyMasteryAriaWithError(), {
      status,
      errorTag: summary.errorTag,
      pct: String(summary.retentionPct),
    })
  }
  if (summary.errorTag !== undefined) {
    return interpolate(copy.studyMasteryAriaErrorNoPct(), {
      status,
      errorTag: summary.errorTag,
    })
  }
  if (summary.retentionPct !== undefined) {
    return interpolate(copy.studyMasteryAria(), {
      status,
      pct: String(summary.retentionPct),
    })
  }
  return interpolate(copy.studyMasteryAriaNoPct(), { status })
}

/** Determine whether `GraphInspector` should display the Study Mastery details card for a node. */
export function hasInspectableStudyMeta(meta: MemoryGraphNodeMeta | undefined): boolean {
  if (meta === undefined) return false
  if (resolveStudyMasterySummary(meta) !== undefined) return true
  if (typeof meta.nextReviewAt === 'string' && meta.nextReviewAt.trim() !== '') return true
  const ref = sanitizeClientStudySourceRef(meta.sourceRef)
  return ref !== undefined && (ref.path !== undefined || ref.title !== undefined)
}

/** Map a stored mastery token (`weak`, `learning`, `reviewing`, `mastered`, `resolved`, `active`) to its locale key. */
export function masteryLevelLocaleKey(mastery: string): GraphKey | undefined {
  switch (mastery.trim().toLowerCase()) {
    case 'weak': return 'studyMasteryLevelWeak'
    case 'learning': return 'studyMasteryLevelLearning'
    case 'reviewing': return 'studyMasteryLevelReviewing'
    case 'mastered': return 'studyMasteryLevelMastered'
    case 'resolved': return 'studyMasteryLevelResolved'
    case 'active': return 'studyMasteryLevelActive'
    default: return undefined
  }
}

/** Format an ISO `nextReviewAt` timestamp into a compact locale-aware date/time string. */
export function formatStudyNextReview(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined
  const trimmed = iso.trim()
  if (trimmed === '') return undefined
  const parsed = Date.parse(trimmed)
  if (!Number.isFinite(parsed)) return trimmed
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(parsed))
}

/** Convert a sanitized {@link StudySourceRef} from `memoryMeta.sourceRef` into a clickable KB {@link GraphSourceRef}. */
export function graphSourceFromMemorySourceRef(raw: unknown): GraphSourceRef | undefined {
  const sanitized = sanitizeClientStudySourceRef(raw)
  if (sanitized === undefined) return undefined
  const label = sanitized.title ?? sanitized.path
  if (label === undefined) return undefined
  return {
    kind: 'kb',
    label,
    ...(sanitized.path === undefined ? {} : { path: sanitized.path }),
    ...(sanitized.libraryId === undefined ? {} : { libraryId: sanitized.libraryId }),
    ...(sanitized.page === undefined ? {} : { page: sanitized.page }),
    ...(sanitized.startLine === undefined ? {} : { startLine: sanitized.startLine }),
    ...(sanitized.expectedSha256 === undefined ? {} : { expectedSha256: sanitized.expectedSha256 }),
  }
}

/**
 * Build a full {@link StudyOpenKnowledgeDetail} payload from a {@link GraphSourceRef} so
 * `KnowledgeEntry` can deep-link straight into `CitationPreviewModal` at exact page/line.
 */
export function buildKnowledgeOpenDetail(
  src: GraphSourceRef,
  sessionId?: string,
): StudyOpenKnowledgeDetail {
  const query = (src.path ?? src.label).trim()
  const sanitized = sanitizeClientStudySourceRef({
    libraryId: src.libraryId,
    path: src.path,
    title: src.label,
    page: src.page,
    startLine: src.startLine ?? src.line,
    expectedSha256: src.expectedSha256,
  })
  return {
    ...(sessionId === undefined ? {} : { sessionId }),
    open: true,
    ...(query === '' ? {} : { query }),
    ...(sanitized?.libraryId === undefined ? {} : { libraryId: sanitized.libraryId }),
    ...(sanitized?.path === undefined ? {} : { path: sanitized.path }),
    ...(sanitized?.title === undefined ? {} : { title: sanitized.title }),
    ...(sanitized?.page === undefined ? {} : { page: sanitized.page }),
    ...(sanitized?.startLine === undefined ? {} : { startLine: sanitized.startLine }),
    ...(sanitized?.expectedSha256 === undefined ? {} : { expectedSha256: sanitized.expectedSha256 }),
  }
}

function resolvePrimaryStudySource(
  memoryMeta: MemoryGraphNodeMeta | undefined,
  sources: readonly GraphSourceRef[] | undefined,
  workspaceFilePath: string | undefined,
  nodeId: string,
): { readonly sourceRef?: StudySourceRef; readonly locationText?: string } {
  const fromMeta = graphSourceFromMemorySourceRef(memoryMeta?.sourceRef)
  const fromSources = sources?.find(item => item.kind === 'kb' || item.kind === 'file')
  const primary = fromMeta ?? fromSources
  const sanitized = sanitizeClientStudySourceRef({
    libraryId: primary?.libraryId,
    path: primary?.path,
    title: primary?.label,
    page: primary?.page,
    startLine: primary?.startLine ?? primary?.line,
    expectedSha256: primary?.expectedSha256,
    graphFilePath: workspaceFilePath,
    nodeId,
  })
  const locationText = primary === undefined ? undefined : formatSourceRef(primary)
  return {
    ...(sanitized === undefined ? {} : { sourceRef: sanitized }),
    ...(locationText === undefined ? {} : { locationText }),
  }
}

/**
 * Build a localized {@link StudyPromptEventDetail} for `抽查此节点` (`quiz`) or `出变式题` (`variant`).
 */
export function buildNodeStudyPromptDetail(params: {
  readonly kind: 'quiz' | 'variant'
  readonly t: (key: GraphKey) => string
  readonly nodeId: string
  readonly label: string
  readonly description?: string | undefined
  readonly memoryMeta?: MemoryGraphNodeMeta | undefined
  readonly sources?: readonly GraphSourceRef[] | undefined
  readonly sessionId?: string | undefined
  readonly workspaceFilePath?: string | undefined
}): StudyPromptEventDetail {
  const { kind, t, nodeId, label, description, memoryMeta, sources, sessionId, workspaceFilePath } = params
  const cleanLabel = label.trim() || nodeId
  const collapsedSummary = (description ?? '').replaceAll(/\s+/gu, ' ').trim()
  const boundedSummary = collapsedSummary === ''
    ? ''
    : sliceClientUtf16Safe(collapsedSummary, CLIENT_STUDY_FIELD_LIMITS.detailMaxChars).trim()
  const summaryPart = boundedSummary === ''
    ? ''
    : interpolate(t('studyPromptSummaryPart'), { summary: boundedSummary })
  const errorTag = memoryMeta?.errorTag?.trim() ?? ''
  const errorPart = errorTag === ''
    ? ''
    : interpolate(t('studyPromptErrorPart'), { errorTag })
  const { sourceRef, locationText } = resolvePrimaryStudySource(memoryMeta, sources, workspaceFilePath, nodeId)
  const sourcePart = locationText === undefined
    ? ''
    : interpolate(t('studyPromptSourcePart'), { source: locationText })

  const templateKey: GraphKey = kind === 'quiz' ? 'promptQuizNode' : 'promptVariantPractice'
  const prompt = interpolate(t(templateKey), {
    label: cleanLabel,
    summaryPart,
    errorPart,
    sourcePart,
  })

  return {
    prompt,
    send: false,
    ...(sessionId === undefined ? {} : { sessionId }),
    conceptId: memoryMeta?.memoryId ?? nodeId,
    topic: memoryMeta?.topic ?? cleanLabel,
    ...(sourceRef === undefined ? {} : { sourceRef }),
  }
}

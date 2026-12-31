/**
 * Browser-safe compound hierarchy projection adapter and FSRS-6 client math for `MemoryGraphViewButton`.
 * Delegates layout/hierarchy projection directly to `@deepseek-ai/dsh-avenlo-graph/memory-projection`
 * (`INLINE_SAFE`) while computing FSRS-6 retrievability/urgency cleanly when raw memory records carry `fsrs`.
 */
import {
  applyMemoryGraphLayout,
  prepareMemoryGraphProjection as prepareSharedMemoryGraphProjection,
  resolveMemoryTrustCertainty,
} from '@deepseek-ai/dsh-avenlo-graph/memory-projection'
import type {
  AvenloGraphEdgeRecord,
  AvenloGraphNodeRecord,
  GraphType,
  MemoryProjectionEntryDto,
  MemoryProjectionSourceRef,
  ProjectMemoriesToGraphOptions,
} from '@deepseek-ai/dsh-avenlo-graph/types'
import { sanitizeClientStudySourceRef } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import { zh } from './locales.ts'

export { applyMemoryGraphLayout, resolveMemoryTrustCertainty }

/** Default FSRS-6 power-law decay exponent `w20`. */
export const FSRS6_DEFAULT_DECAY = 0.1542
const FSRS_DEFAULT_TARGET_RETENTION = 0.85
const MS_PER_DAY = 86_400_000

/** Minimal browser-safe FSRS-6 state shape read from memory records during client projection. */
export interface ClientFsrsStateLike {
  readonly stabilityDays: number
  readonly lastReviewedAt: string
  readonly nextReviewAt?: string | undefined
  readonly difficulty?: number | undefined
  readonly reps?: number | undefined
  readonly lapses?: number | undefined
  readonly verifiedIntervals?: number | undefined
}

/** Memory projection entry optionally carrying raw FSRS-6 state for client-side retrievability evaluation. */
export type ClientMemoryProjectionEntry = MemoryProjectionEntryDto & {
  readonly fsrs?: ClientFsrsStateLike | undefined
}

/** Projected study-domain metadata extracted from a memory record or DTO. */
export interface ProjectedMemoryStudyFields {
  readonly domain?: string | undefined
  readonly mastery?: string | undefined
  readonly errorTag?: string | undefined
  readonly sourceRef?: MemoryProjectionSourceRef | undefined
  readonly fsrsRetrievability?: number | undefined
  readonly fsrsUrgency?: number | undefined
  readonly nextReviewAt?: string | undefined
}

const clampUnit = (value: number): number => Math.min(1, Math.max(0, value))
const clampUrgency = (value: number): number => Math.min(2, Math.max(0, value))
const round3 = (value: number): number => Math.round(value * 1000) / 1000

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cleanOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const collapsed = value.replaceAll(/\s+/gu, ' ').trim()
  return collapsed.length > 0 ? collapsed : undefined
}

function readClampedRange(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return round3(Math.min(max, Math.max(0, value)))
}

function readFsrsState(raw: unknown): ClientFsrsStateLike | undefined {
  if (!isPlainRecord(raw)) return undefined
  const stabilityDays = raw.stabilityDays
  const lastReviewedAt = raw.lastReviewedAt
  if (typeof stabilityDays !== 'number' || !Number.isFinite(stabilityDays)) return undefined
  if (typeof lastReviewedAt !== 'string' || lastReviewedAt.trim() === '') return undefined
  const nextReviewAt = cleanOptionalText(raw.nextReviewAt)
  return {
    stabilityDays,
    lastReviewedAt,
    ...(nextReviewAt === undefined ? {} : { nextReviewAt }),
  }
}

function sanitizeProjectedSourceRef(raw: unknown): MemoryProjectionSourceRef | undefined {
  const sanitized = sanitizeClientStudySourceRef(raw)
  if (sanitized === undefined) return undefined
  const out: MemoryProjectionSourceRef = {
    ...(sanitized.libraryId === undefined ? {} : { libraryId: sanitized.libraryId }),
    ...(sanitized.path === undefined ? {} : { path: sanitized.path }),
    ...(sanitized.title === undefined ? {} : { title: sanitized.title }),
    ...(sanitized.page === undefined ? {} : { page: sanitized.page }),
    ...(sanitized.startLine === undefined ? {} : { startLine: sanitized.startLine }),
    ...(sanitized.expectedSha256 === undefined ? {} : { expectedSha256: sanitized.expectedSha256 }),
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Compute FSRS-6 power-law retrievability `R(t, S) = (1 + factor * elapsedDays / S)^(-w20)` in `[0, 1]`,
 * where `factor = 0.9^(-1 / w20) - 1` so `R(S, S) = 0.9`.
 * @param state - Browser-safe FSRS-6 state snapshot (`stabilityDays`, `lastReviewedAt`).
 * @param nowMs - Evaluation timestamp in Unix milliseconds (defaults to `Date.now()`).
 * @param decayExponent - FSRS-6 decay exponent `w20` (defaults to `0.1542`).
 * @returns Clamped retrievability in `[0, 1]`.
 */
export function computeClientFsrsRetrievability(
  state: ClientFsrsStateLike,
  nowMs: number = Date.now(),
  decayExponent: number = FSRS6_DEFAULT_DECAY,
): number {
  const lastMs = Date.parse(state.lastReviewedAt)
  if (!Number.isFinite(lastMs) || !Number.isFinite(nowMs) || !Number.isFinite(state.stabilityDays)) return 0.5
  const elapsedDays = Math.max(0, (nowMs - lastMs) / MS_PER_DAY)
  const stability = Math.max(0.1, state.stabilityDays)
  const decay = Math.max(0.05, Number.isFinite(decayExponent) ? decayExponent : FSRS6_DEFAULT_DECAY)
  const factor = Math.pow(0.9, -1 / decay) - 1
  return round3(clampUnit(Math.pow(1 + factor * (elapsedDays / stability), -decay)))
}

/**
 * Compute review urgency in `[0, 2]` matching backend `computeStudyReviewUrgency` in `memory/src/fsrs.ts`.
 * Mastered records report `0`; otherwise urgency equals `clamp((1 - R) + max(0, 0.85 - R) * 1.5, 0, 2)`.
 * @param retrievability - FSRS-6 retrievability in `[0, 1]`.
 * @param mastery - Optional mastery label (`'mastered'` yields `0`).
 * @returns Clamped urgency in `[0, 2]`.
 */
export function computeClientFsrsUrgency(retrievability: number, mastery?: string): number {
  if (mastery?.trim().toLowerCase() === 'mastered') return 0
  const safeR = Number.isFinite(retrievability) ? clampUnit(retrievability) : 0.5
  const deficit = Math.max(0, FSRS_DEFAULT_TARGET_RETENTION - safeR)
  const base = 1 - safeR
  return round3(clampUrgency(base + deficit * 1.5))
}

/**
 * Extract study-domain fields (`domain`, `mastery`, `errorTag`, `sourceRef`) and precomputed or
 * FSRS-6 computed `fsrsRetrievability`, `fsrsUrgency`, and `nextReviewAt` from a raw memory record or DTO.
 * @param raw - Raw memory record or projection DTO object.
 * @param nowMs - Evaluation timestamp in Unix milliseconds (defaults to `Date.now()`).
 * @returns Normalized study metadata fields ready for {@link MemoryProjectionEntryDto}.
 */
export function projectMemoryRecordStudyFields(
  raw: object,
  nowMs: number = Date.now(),
): ProjectedMemoryStudyFields {
  const domain = cleanOptionalText(Reflect.get(raw, 'domain'))
  const mastery = cleanOptionalText(Reflect.get(raw, 'mastery'))
  const errorTag = cleanOptionalText(Reflect.get(raw, 'errorTag'))
  const sourceRef = sanitizeProjectedSourceRef(Reflect.get(raw, 'sourceRef'))
  const fsrs = readFsrsState(Reflect.get(raw, 'fsrs'))

  const precomputedR = readClampedRange(Reflect.get(raw, 'fsrsRetrievability'), 1) ?? readClampedRange(Reflect.get(raw, 'retrievability'), 1)
  const fsrsRetrievability = precomputedR ?? (fsrs === undefined ? undefined : computeClientFsrsRetrievability(fsrs, nowMs))

  const precomputedUrgency = readClampedRange(Reflect.get(raw, 'fsrsUrgency'), 2) ?? readClampedRange(Reflect.get(raw, 'urgency'), 2)
  const fsrsUrgency = precomputedUrgency
    ?? (fsrsRetrievability === undefined ? undefined : computeClientFsrsUrgency(fsrsRetrievability, mastery))

  const nextReviewAt = cleanOptionalText(Reflect.get(raw, 'nextReviewAt')) ?? fsrs?.nextReviewAt

  return {
    ...(domain === undefined ? {} : { domain }),
    ...(mastery === undefined ? {} : { mastery }),
    ...(errorTag === undefined ? {} : { errorTag }),
    ...(sourceRef === undefined ? {} : { sourceRef }),
    ...(fsrsRetrievability === undefined ? {} : { fsrsRetrievability }),
    ...(fsrsUrgency === undefined ? {} : { fsrsUrgency }),
    ...(nextReviewAt === undefined ? {} : { nextReviewAt }),
  }
}

/**
 * Build compound scene/topic frame hierarchy from plain memory snapshot DTOs using client locale defaults.
 * Enriches entries carrying raw `fsrs` state with browser-safe FSRS-6 retrievability, urgency, and nextReviewAt.
 * @param entries - Plain memory snapshot DTOs (optionally carrying raw `fsrs` state) to project.
 * @param options - Optional title, graph type, layout direction, truncation limits, and nesting toggles.
 * @param nowMs - Optional evaluation timestamp in Unix milliseconds for FSRS-6 math.
 * @returns Prepared compound hierarchy ready for layout.
 */
export function prepareMemoryGraphProjection(
  entries: readonly ClientMemoryProjectionEntry[],
  options: ProjectMemoriesToGraphOptions = {},
  nowMs: number = Date.now(),
): {
  readonly name: string
  readonly graphType: GraphType
  readonly direction: 'LR' | 'TB' | 'auto'
  readonly nodes: readonly AvenloGraphNodeRecord[]
  readonly edges: readonly AvenloGraphEdgeRecord[]
} {
  const needsEnrichment = entries.some(entry => entry.fsrs !== undefined)
  const normalizedEntries: readonly MemoryProjectionEntryDto[] = needsEnrichment
    ? entries.map((entry) => {
      if (entry.fsrs === undefined) return entry
      const projected = projectMemoryRecordStudyFields(entry, nowMs)
      return {
        ...entry,
        ...projected,
      }
    })
    : entries
  return prepareSharedMemoryGraphProjection(normalizedEntries, {
    ...options,
    name: options.name ?? zh.memoryGraphTitle,
    defaultSceneLabel: options.defaultSceneLabel ?? zh.memoryGraphDefaultScene,
    untitledNodeLabel: options.untitledNodeLabel ?? zh.memoryGraphUntitledNode,
  })
}

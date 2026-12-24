/** Pure helpers for growth auto-evolution state, legacy preset filtering, and trait origin metadata. */
import type { GrowthEvolutionResult, GrowthEvolutionScope, GrowthTrait, PersonaRecord } from '@deepseek-ai/dsh-avenlo-companion/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Minimum allowed turn cadence for automatic growth evolution. */
export const GROWTH_AUTO_EVOLVE_MIN_TURNS = 10
/** Maximum allowed turn cadence for automatic growth evolution. */
export const GROWTH_AUTO_EVOLVE_MAX_TURNS = 500
/** Default turn cadence when Host metadata is absent. */
export const GROWTH_AUTO_EVOLVE_DEFAULT_TURNS = 30

/** Backward-compatible optional auto-evolution telemetry fields extended onto {@link PersonaRecord}. */
export interface GrowthAutoEvolutionMeta {
  readonly growthAutoEvolveEnabled?: boolean | undefined
  readonly growthAutoEvolveEvery?: number | undefined
  readonly growthTurnsSinceLastEvolve?: number | undefined
  readonly growthLastEvolvedAt?: number | undefined
  readonly growthLastEvolveSummary?: string | undefined
}

/** Structural union of {@link PersonaRecord} with optional cross-device auto-evolution telemetry. */
export type PersonaRecordWithGrowthMeta = PersonaRecord & GrowthAutoEvolutionMeta

/** Normalized UI-ready auto-evolution telemetry derived from a persona record. */
export interface NormalizedGrowthAutoEvolution {
  readonly enabled: boolean
  readonly everyTurns: number
  readonly turnsSince: number
  readonly lastEvolvedAt: number | undefined
  readonly lastSummary: string | undefined
}

/** Discriminated status of the most recent manual or global growth evolution trigger. */
export type GrowthEvolutionStatusState =
  | ({ readonly kind: 'done' } & GrowthEvolutionResult)
  | { readonly kind: 'failed'; readonly detail: string }
  | null

/** Origin category for rendering transparent source badges on growth items. */
export type GrowthOriginKind = 'legacy_preset' | 'manual' | 'evolved'

const LEGACY_BUILTIN_PRESET_SIGNATURES: ReadonlySet<string> = new Set([
  '遇到复杂话题，习惯先给简短结论，再按对方的兴趣逐步展开。',
  '轻松交流时带一点俏皮和自嘲，认真做事时保持清楚、稳妥的表达。',
  '喜欢整理零散灵感，完成一件事后用几句话回顾进展和接下来能做的小步骤。',
])

const LEGACY_BUILTIN_SOURCE_PATTERN = /^(?:builtin|default[-_]?preset)$/iu
const MANUAL_SOURCE_PATTERN = /^(?:manual|owner-ui)$/iu

/** Clamp an optional turn cadence into the supported `[10, 500]` integer range (default `30`). */
export function clampGrowthEveryTurns(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return GROWTH_AUTO_EVOLVE_DEFAULT_TURNS
  return Math.min(GROWTH_AUTO_EVOLVE_MAX_TURNS, Math.max(GROWTH_AUTO_EVOLVE_MIN_TURNS, Math.round(value)))
}

/** Strictly parse and validate a user-entered cadence string against `[10, 500]`. */
export function parseGrowthEveryTurnsInput(
  raw: string,
): { readonly ok: true; readonly value: number } | { readonly ok: false } {
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) return { ok: false }
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed) || parsed < GROWTH_AUTO_EVOLVE_MIN_TURNS || parsed > GROWTH_AUTO_EVOLVE_MAX_TURNS) {
    return { ok: false }
  }
  return { ok: true, value: parsed }
}

/** Read backward-compatible auto-evolution metadata from a {@link PersonaRecord}. */
export function readGrowthAutoEvolution(persona: PersonaRecordWithGrowthMeta): NormalizedGrowthAutoEvolution {
  const enabled = typeof persona.growthAutoEvolveEnabled === 'boolean' ? persona.growthAutoEvolveEnabled : true
  const everyTurns = clampGrowthEveryTurns(persona.growthAutoEvolveEvery)
  const rawTurns = persona.growthTurnsSinceLastEvolve
  const turnsSince = typeof rawTurns === 'number' && Number.isFinite(rawTurns) && rawTurns >= 0
    ? Math.floor(rawTurns)
    : 0
  const rawLastAt = persona.growthLastEvolvedAt
  const lastEvolvedAt = typeof rawLastAt === 'number' && Number.isFinite(rawLastAt) && rawLastAt > 0
    ? rawLastAt
    : undefined
  const rawSummary = persona.growthLastEvolveSummary
  const lastSummary = typeof rawSummary === 'string' && rawSummary.trim().length > 0
    ? rawSummary.trim()
    : undefined
  return { enabled, everyTurns, turnsSince, lastEvolvedAt, lastSummary }
}

/** Count non-empty linked memory evidence IDs attached to a growth trait. */
export function countGrowthEvidence(trait: Pick<GrowthTrait, 'evidenceMemoryIds'>): number {
  return trait.evidenceMemoryIds?.filter(id => id.trim().length > 0).length ?? 0
}

/** Detect whether a growth trait was manually authored via the UI. */
export function isManualGrowthTrait(trait: Pick<GrowthTrait, 'source'>): boolean {
  const source = trait.source.trim()
  return MANUAL_SOURCE_PATTERN.test(source) || source.includes('用户界面直接编辑')
}

/** Detect legacy ungrounded built-in default preset items that were never evolved from real chats. */
export function isLegacyPresetGrowthTrait(
  trait: Pick<GrowthTrait, 'text' | 'source' | 'evidenceMemoryIds'>,
): boolean {
  if (countGrowthEvidence(trait) > 0) return false
  const source = trait.source.trim()
  if (source.includes('插件内置初始') || LEGACY_BUILTIN_SOURCE_PATTERN.test(source)) return true
  if (isManualGrowthTrait(trait)) return false
  return LEGACY_BUILTIN_PRESET_SIGNATURES.has(trait.text.trim())
}

/** Classify a growth trait's origin for transparent display tags. */
export function classifyGrowthOrigin(
  trait: Pick<GrowthTrait, 'text' | 'source' | 'evidenceMemoryIds'>,
): GrowthOriginKind {
  if (isLegacyPresetGrowthTrait(trait)) return 'legacy_preset'
  if (isManualGrowthTrait(trait)) return 'manual'
  return 'evolved'
}

/** Filter out legacy ungrounded built-in defaults and sort real traits by relevance (enabled -> pinned -> recency). */
export function filterRealGrowthTraits(growth: readonly GrowthTrait[]): readonly GrowthTrait[] {
  return growth
    .filter(item => !isLegacyPresetGrowthTrait(item))
    .sort((left, right) =>
      Number(right.enabled) - Number(left.enabled)
      || Number(right.pinned) - Number(left.pinned)
      || right.updatedAt - left.updatedAt
      || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    )
}

/** Format an epoch-millisecond timestamp as local `YYYY-MM-DD HH:mm`, or `null` when invalid. */
export function formatGrowthTimestamp(timestampMs: number | undefined): string | null {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) return null
  const date = new Date(timestampMs)
  if (Number.isNaN(date.getTime())) return null
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** Extract root-failure and root-skip counters from a growth evolution result. */
export function summarizeGrowthEvolutionRoots(result: GrowthEvolutionResult): {
  readonly failures: number
  readonly skipped: number
} {
  const failures = result.roots?.filter(root => root.status === 'failed' || root.status === 'interrupted').length
    ?? Number(result.interrupted === true)
  const skipped = (result.roots?.filter(root => root.status === 'skipped').length ?? 0) + (result.skippedRoots ?? 0)
  return { failures, skipped }
}

/** Resolve the preferred global growth evolution handler with legacy session fallback. */
export function resolveGlobalGrowthEvolve(
  actions: {
    readonly evolveGrowthGlobal?: ((signal: AbortSignal) => Promise<GrowthEvolutionResult>) | undefined
    readonly evolveGrowth?: (
      (sessionId: SessionId, signal: AbortSignal, scope?: GrowthEvolutionScope) => Promise<GrowthEvolutionResult>
    ) | undefined
  } | undefined,
  sessionId: SessionId | undefined,
): ((signal: AbortSignal) => Promise<GrowthEvolutionResult>) | undefined {
  if (actions?.evolveGrowthGlobal !== undefined) return actions.evolveGrowthGlobal
  if (sessionId !== undefined && actions?.evolveGrowth !== undefined) {
    const run = actions.evolveGrowth
    return signal => run(sessionId, signal, 'all')
  }
  return undefined
}

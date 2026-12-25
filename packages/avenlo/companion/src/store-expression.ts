/** `CompanionStore.expressionSnapshotInputs` 的纯投影构建辅助。 */
import type { SessionId } from '@deepseek-ai/dsh-session'
import { computeAmbientNow, type AmbientLifeInput } from './ambient.ts'
import type { BodyCueSummary } from './body-state.ts'
import type { ExpressionSnapshotInput } from './context.ts'
import { classifyMoodLevel } from './kv-cache-shield.ts'
import { builtinLifeSource, initializationDay } from './life.ts'
import { computeRelationshipSummary, type RelationshipLifeDigest } from './relationship.ts'
import type { CrossSurfaceRelationshipMetrics } from './relationship-metrics.ts'
import { pickDefined } from './shared.ts'
import type {
  CompanionAmbientNow,
  CompanionRecentPetMoment,
  CompanionRelationshipSummary,
  MoodState,
  PersonaRecord,
} from './types.ts'

export interface CompanionExpressionSnapshotInputs {
  readonly snapshot: ExpressionSnapshotInput
  readonly customSchedule: boolean
  readonly body: BodyCueSummary
  readonly ambient: CompanionAmbientNow
  readonly relationship?: {
    readonly stageId: CompanionRelationshipSummary['stageId']
    readonly stageLabel: string
    readonly toneHint: string
  }
  readonly recentPetMoment?: CompanionRecentPetMoment
  readonly subjectiveInsights: readonly string[]
  readonly moodLevel: string
  readonly moodLabel: string
}

export function buildCompanionExpressionSnapshotInputs(params: {
  readonly sessionId: SessionId
  readonly safeNow: number
  readonly record: PersonaRecord
  readonly mood: MoodState
  readonly moodEnabled: boolean
  readonly moodSettled: { readonly label: string; readonly current: MoodState['current'] }
  readonly proactivity: number
  readonly scheduleSource: string | undefined
  readonly body: BodyCueSummary
  readonly ambientInput: AmbientLifeInput
  readonly relationshipDigest: RelationshipLifeDigest
  readonly crossSurfaceMetrics: CrossSurfaceRelationshipMetrics
  readonly recentPetMoment: CompanionRecentPetMoment | undefined
  readonly subjectiveInsights: readonly string[]
  readonly sharedMemoryCount: number | undefined
}): CompanionExpressionSnapshotInputs {
  const {
    sessionId,
    safeNow,
    record,
    mood,
    moodEnabled,
    moodSettled,
    proactivity,
    scheduleSource,
    body,
    ambientInput,
    relationshipDigest,
    crossSurfaceMetrics,
    recentPetMoment,
    subjectiveInsights,
    sharedMemoryCount,
  } = params
  const customSchedule = scheduleSource !== builtinLifeSource
  const moodLabel = !moodEnabled ? '' : moodSettled.label.trim()
  const moodLevel = classifyMoodLevel({ label: mood.label, current: { ...mood.current } }, moodEnabled)
  const ambient = computeAmbientNow(ambientInput, body, safeNow, sessionId)
  const relSummary = computeRelationshipSummary({
    body,
    life: relationshipDigest,
    now: safeNow,
    ...crossSurfaceMetrics,
    ...pickDefined({ sharedMemoryCount }),
  })
  const hasProgressedMilestone = relSummary.milestones.some(
    item => item.achieved && item.id !== 'first-meeting',
  )
  const relationship = relSummary.stageId !== 'acquaintance' || hasProgressedMilestone
    ? { stageId: relSummary.stageId, stageLabel: relSummary.stageLabel, toneHint: relSummary.toneHint }
    : undefined
  const style = record.style
  const snapshot: ExpressionSnapshotInput = {
    silent: record.silent,
    proactivity,
    moodEnabled,
    mood: { label: moodSettled.label, current: moodSettled.current },
    persona: {
      style: {
        playfulness: style.playfulness,
        proactivity: style.proactivity,
        length: style.length,
        cute: style.cute,
        action: style.action,
        custom: style.custom,
        swearLevel: style.swearLevel,
        swearWords: [...style.swearWords],
        filler: style.filler,
        selfMock: style.selfMock,
        ...pickDefined({
          userAddresses: style.userAddresses?.length ? style.userAddresses.map(entry => ({ ...entry })) : undefined,
        }),
      },
    },
  }
  return {
    snapshot,
    customSchedule,
    body,
    ambient,
    ...pickDefined({ relationship, recentPetMoment }),
    subjectiveInsights,
    moodLevel,
    moodLabel,
  }
}

export { initializationDay }

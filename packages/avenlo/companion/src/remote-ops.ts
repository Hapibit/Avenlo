/** `CompanionUiRemote` 的纯辅助操作（无权限绕过，均由调用方先执行拥有者鉴权）。 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AttentionEscalation } from './attention-arbiter.ts'
import { emitCompanionUpdated } from './events.ts'
import { pickDefined } from './shared.ts'
import type { CompanionStore } from './store.ts'
import type { CompanionLearningAnchorInput, CompanionUserRhythmSummary } from './types.ts'
import type { UserRhythmStore } from './user-rhythm-store.ts'

export function recordLearningSignalOp(input: {
  readonly ctx: Context
  readonly store: CompanionStore
  readonly assertLiveRootSession: (sessionId: string) => void
  readonly publish: () => void
  readonly sessionId: string
  readonly kind: 'explored' | 'aha' | 'confused'
  readonly topic: string
  readonly title: string | undefined
  readonly detail: string | undefined
} & CompanionLearningAnchorInput): { recorded: boolean } {
  const trimmedSession = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
  if (!trimmedSession) return { recorded: false }
  try {
    input.assertLiveRootSession(trimmedSession)
  } catch (error: unknown) {
    if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) throw error
    input.ctx.logger.debug('companion: recordLearningSignal skipped inactive root session %s: %s', trimmedSession, error)
    return { recorded: false }
  }
  const stored = input.store.recordLearningSignal(SessionId(trimmedSession), {
    kind: input.kind,
    topic: input.topic,
    ...pickDefined({
      title: input.title,
      detail: input.detail,
      graphFilePath: input.graphFilePath,
      sourceDoc: input.sourceDoc,
      sourceRef: input.sourceRef,
    }),
  })
  if (stored !== undefined) {
    input.publish()
    emitCompanionUpdated(input.ctx, 'learning')
  }
  return { recorded: stored !== undefined }
}

export function listEscalationsOp(
  ctx: Context,
  sessionId: string | undefined,
): readonly Omit<AttentionEscalation, 'metadata'>[] {
  const gate = ctx.get('avenloAttentionGate')
  if (gate === undefined || typeof gate.listEscalations !== 'function') return []
  return gate.listEscalations(sessionId).map(({ metadata: _metadata, ...rest }) => rest)
}

export function acknowledgeEscalationOp(ctx: Context, id: string, changed: () => void): boolean {
  if (typeof id !== 'string' || id.trim().length === 0) return false
  const gate = ctx.get('avenloAttentionGate')
  if (gate === undefined || typeof gate.acknowledgeEscalation !== 'function') return false
  const acknowledged = gate.acknowledgeEscalation(id.trim())
  if (acknowledged) changed()
  return acknowledged
}

export function getUserRhythmSummaryOp(rhythmStore: UserRhythmStore | undefined): CompanionUserRhythmSummary {
  if (rhythmStore !== undefined) return rhythmStore.getSummaryForUi()
  return {
    hasSummary: false, recordedDays: 0, sampleDays: 0, totalBuckets: 0,
    activeStartHour: null, activeEndHour: null, peakFocusHours: [], peakRelaxHours: [], pacingHint: null,
  }
}

export async function clearUserRhythmOp(
  ctx: Context,
  store: CompanionStore,
  rhythmStore: UserRhythmStore | undefined,
  changed: () => void,
  signal: AbortSignal,
): Promise<{ cleared: boolean; removedDays: number }> {
  const removedDays = rhythmStore !== undefined
    ? await rhythmStore.clear(signal)
    : store.coreDb().withImmediateTx((_db, prepare) => {
      const row = prepare('SELECT COUNT(*) AS cnt FROM companion_rhythm_days').get() as { cnt?: unknown } | undefined
      prepare('DELETE FROM companion_rhythm_days').run()
      return typeof row?.cnt === 'number' ? row.cnt : 0
    })
  changed()
  emitCompanionUpdated(ctx, 'life')
  return { cleared: true, removedDays }
}

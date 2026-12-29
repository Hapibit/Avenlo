/** Session-header capsule runtime adapter bridging memory, companion, proactive, and layout services. */
import type { Context } from '@deepseek-ai/cordis'
import { callOptionalMethod, getOptionalMethod, isPlainRecord, pickDefined, unwrapDynamicReply } from '@deepseek-ai/dsh-client-ui-avenlo-kit/client'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-avenlo-memory/remote'
import type {} from '@deepseek-ai/dsh-avenlo-companion/remote'
import type { MemoryId, SessionMemoryLens } from '@deepseek-ai/dsh-avenlo-memory/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { COMPANION_PANEL_ID } from './CompanionPage.tsx'
import type { CompanionCapsuleRuntime } from './CompanionCapsule.tsx'
import type { CompanionTeachingStyle } from './types.ts'
import {
  callBestEffort,
  extractSessionMutedIds,
  logOptionalError,
  optionalCompanion,
  optionalService,
  prefillSessionDraftInContext,
  type LiveExpressionTracker,
} from './mount-helpers.ts'
import {
  readCueStatusFromRemote,
  readDueStudyReviewsFromRemote,
  readPendingDraftCountFromRemote,
  runConsolidateNowOnRemote,
} from './mount-memory-remote.ts'
import {
  parseLifeHeroSnapshot,
  readProactiveBudgetFromRemotes,
  setVibePresetOnCompanion,
  writeProactiveBudgetToRemotes,
} from './mount-companion-remote.ts'

export function createCapsuleRuntime(
  ctx: Context,
  sessionId: SessionId,
  liveExpression: LiveExpressionTracker,
): CompanionCapsuleRuntime {
  const memoryRemote = ctx.remote.avenloMemory
  const reviewDraftSingle = async (id: string, approve: boolean, signal: AbortSignal): Promise<void> => {
    if (!approve && getOptionalMethod(memoryRemote, 'reject') !== undefined) {
      await callOptionalMethod(memoryRemote, 'reject', sessionId, [id], signal)
      return
    }
    if (getOptionalMethod(memoryRemote, 'prepareOwner') !== undefined && getOptionalMethod(memoryRemote, 'commitOwner') !== undefined) {
      const plan = unwrapDynamicReply(await memoryRemote.prepareOwner({
        kind: 'review',
        approveIds: approve ? [id as MemoryId] : [],
        rejectIds: approve ? [] : [id as MemoryId],
      }, signal))
      let committed = false
      try {
        signal.throwIfAborted()
        unwrapDynamicReply(await memoryRemote.commitOwner(plan.id, signal))
        committed = true
        return
      } finally {
        if (!committed) {
          callBestEffort(ctx.logger, 'avenloMemory.cancelOwner', memoryRemote, 'cancelOwner', undefined, plan.id, new AbortController().signal)
        }
      }
    }
    if (!approve) throw new Error('memory: reject unavailable')
    unwrapDynamicReply(await memoryRemote.review(sessionId, [id as MemoryId], signal))
  }

  return {
    getLiveExpression: () => liveExpression.getSnapshot(sessionId),
    subscribeLiveExpression: listener => liveExpression.subscribe(listener),
    async readCapsuleStatus(targetSessionId, signal) {
      const effectiveSession = targetSessionId ?? sessionId
      const [cueStatus, pendingDraftsCount, proactive, dueReviews] = await Promise.all([
        readCueStatusFromRemote(memoryRemote, effectiveSession, signal, undefined, ctx.logger),
        readPendingDraftCountFromRemote(memoryRemote, effectiveSession, signal, ctx.logger),
        readProactiveBudgetFromRemotes(ctx, effectiveSession, signal),
        readDueStudyReviewsFromRemote(memoryRemote, effectiveSession, 10, signal, ctx.logger),
      ])
      liveExpression.update({ pendingCount: (cueStatus?.count ?? 0) + pendingDraftsCount }, effectiveSession)
      let teachingStyle: CompanionTeachingStyle | undefined
      try {
        const rawHero = await callOptionalMethod(optionalCompanion(ctx), 'getLifeHeroSnapshot', effectiveSession, signal)
        if (isPlainRecord(rawHero)) teachingStyle = parseLifeHeroSnapshot(rawHero).teachingStyle
      } catch (error: unknown) {
        logOptionalError(ctx.logger, 'companion.getLifeHeroSnapshot', error, signal)
      }
      let sessionLens: SessionMemoryLens | undefined
      try {
        const rawPolicy = await callOptionalMethod(memoryRemote, 'getSessionPolicy', effectiveSession, signal)
        const mutedIds = extractSessionMutedIds(rawPolicy)
        if (isPlainRecord(rawPolicy) && (rawPolicy.lens === 'full' || rawPolicy.lens === 'workspace' || rawPolicy.lens === 'incognito')) {
          sessionLens = rawPolicy.lens
        }
        if (sessionLens !== undefined || mutedIds !== undefined) {
          liveExpression.update(
            {
              ...(sessionLens === undefined ? {} : { sessionLens }),
              ...(mutedIds === undefined ? {} : { mutedIds }),
            },
            effectiveSession,
          )
        }
      } catch (error: unknown) {
        logOptionalError(ctx.logger, 'avenloMemory.getSessionPolicy', error, signal)
      }
      return pickDefined({
        cueStatus,
        pendingDraftsCount,
        dueStudyReviewCount: dueReviews.length,
        proactive,
        teachingStyle,
        sessionLens,
      })
    },
    async setSessionLens(targetSessionId, lens, signal) {
      if (getOptionalMethod(memoryRemote, 'setSessionLens') === undefined) return
      await callOptionalMethod(memoryRemote, 'setSessionLens', targetSessionId, lens, signal)
      liveExpression.update({ sessionLens: lens }, targetSessionId)
    },
    listDueStudyReviews: (targetSessionId, signal) =>
      readDueStudyReviewsFromRemote(memoryRemote, targetSessionId ?? sessionId, 10, signal, ctx.logger),
    recordStudyReview: async (targetSessionId, id, rating, signal) => {
      const value = await callOptionalMethod<{ readonly promotedToMastered?: boolean }>(
        memoryRemote,
        'recordStudyReview',
        targetSessionId ?? sessionId,
        id,
        rating,
        signal,
      )
      return pickDefined({ promotedToMastered: value?.promotedToMastered })
    },
    setVibePreset: (preset, signal) => setVibePresetOnCompanion(ctx, preset, signal, liveExpression),
    async setTeachingStyle(style, signal) {
      const companion = optionalCompanion(ctx)
      if (companion === undefined || getOptionalMethod(companion, 'setTeachingStyle') === undefined) {
        throw new Error('avenloCompanion: setTeachingStyle is unavailable')
      }
      await callOptionalMethod(companion, 'setTeachingStyle', style, signal)
    },
    prefillSessionDraft: (targetSessionId, text) => prefillSessionDraftInContext(ctx, targetSessionId, text),
    setProactiveSettings: (patch, signal) => writeProactiveBudgetToRemotes(ctx, patch, signal, liveExpression),
    consolidateNow: (targetSessionId, trigger, signal) =>
      runConsolidateNowOnRemote(memoryRemote, targetSessionId, trigger, signal, liveExpression),
    async dismissCuePrompt(targetSessionId, signal) {
      const effectiveSession = targetSessionId ?? sessionId
      await callOptionalMethod(memoryRemote, 'dismissCuePrompt', effectiveSession, signal)
      const remainingDrafts = await readPendingDraftCountFromRemote(memoryRemote, effectiveSession, signal, ctx.logger)
      liveExpression.update({ pendingCount: remainingDrafts }, effectiveSession)
    },
    approveDraft: (id, signal) => reviewDraftSingle(id, true, signal),
    rejectDraft: (id, signal) => reviewDraftSingle(id, false, signal),
    async revertMemoryWrite(id, signal) {
      if (getOptionalMethod(memoryRemote, 'revertWrite') !== undefined) {
        await callOptionalMethod(memoryRemote, 'revertWrite', sessionId, id as MemoryId, signal)
        return
      }
      unwrapDynamicReply(await memoryRemote.forget(sessionId, [id as MemoryId], signal))
    },
    openStudio() {
      const layout = optionalService(ctx, 'layout')
      const selectPanel = getOptionalMethod(layout, 'selectPanel')
      if (selectPanel === undefined || layout === undefined) return false
      try {
        selectPanel.call(layout, COMPANION_PANEL_ID)
        return true
      } catch (error: unknown) {
        logOptionalError(ctx.logger, 'layout.selectPanel', error)
        return false
      }
    },
  }
}

/**
 * `avenlo-memory` 的 `agent/pre-step` 召回、核心增量投影、子代理快照注入与动态预算裁剪钩子。
 * Strictly acyclic: never imports `index.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { budgetDynamicPreStepBlocks } from './budget-ledger.ts'
import { isStudyMemoryText } from './confirmation-policy.ts'
import {
  buildRootCorePreStepDeltas, collectInContextEpistemicIds, extractRecallTexts, isAgentInReadOnlyPlanMode,
  matchDeliveredCoreRecords, resolvePreStepAbstainScore, resolvePreStepTurnId, resolvePreStepWorkspaceName,
  runPreStepV3EnrichmentWithDeferredProspective, schedulePreStepUsagePromotion, shouldRunPreStepRecall,
  type PendingRootDelta, type RecallMessageLike, type RootCoreProjection, type TextMessageLike,
} from './index-prestep-helpers.ts'
import {
  joinNonCompanionText, readMessageId, type SubagentProjection, type TurnAdoptionSignal,
} from './index-services.ts'
import { escapeXmlAngles, isAbortError, pickDefined, sliceSafeUtf16, touchLruMap } from './internal-helpers.ts'
import { hasPersonalFactRecallEvidence } from './personal-fact-query.ts'
import { CORE_UPDATE_HEADER } from './prestep-token-budget.ts'
import {
  buildPitfallGuidanceDelta, extractRecentlyFailedToolsFromMessages, filterCoreUpdateEntriesForActiveKbTurn,
  getOptionalAvenloKnowledge, trimPreRecallForActiveKbTurn,
} from './procedural-skill-lifecycle.ts'
import { AUTO_RECALL_CIRCUIT_BREAK_SCORE, inferRecallQueryDomain } from './retrieval-harness.ts'
import { isSkydiveContinuation } from './sources.ts'
import type { MemoryStore } from './store.ts'
import { detectScopedHitContradictions } from './store-health.ts'
import { isLiveNonSubagentRoot, renderSubagentWorkspaceSnapshot } from './subagent-bridge.ts'
import { detectPersonalFactQuery } from './tombstone-abstention.ts'
import type { MemoryId, MemoryRecord, SessionMemoryLens } from './types.ts'
import { memoryView } from './workspace.ts'

const MAX_INVALIDATION_DELTA = 8
const MAX_CORE_UPDATE_DELTA = 6

const LENS_POLICY_BLOCKS: Record<SessionMemoryLens, string> = {
  incognito: '<memory_policy>\n用户已将当前会话切换为「无痕模式」，本会话暂停引用长期记忆，请忽略前文注入的历史记忆。\n</memory_policy>',
  workspace:
    '<memory_policy>\n用户已将当前会话切换为「仅本项目模式」，本会话仅参考当前工作区与本会话记忆，请勿引用跨项目全局记忆。\n</memory_policy>',
  full: '<memory_policy>\n用户已恢复当前会话的完整记忆模式，可正常参考适用范围内的长期记忆。\n</memory_policy>',
}

/** 注册 `agent/pre-step` 记忆注入钩子所需的运行时依赖。 */
export interface RegisterPreStepHookParams {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly pluginName: 'avenlo-memory'
  readonly lifetimeSignal: AbortSignal
  readonly maxRecentBytes: number
  readonly getVisibleSeqs: (session: Agent['session']) => ReadonlySet<number>
  readonly syncWorkspaceAnchors: () => void
  readonly subagentProjections: Map<Agent, SubagentProjection>
  readonly rootCoreProjections: Map<SessionId, RootCoreProjection>
  readonly pendingRootDeltaCommits: Map<SessionId, PendingRootDelta>
  readonly lastZeroHitPreRecall: Map<SessionId, { readonly query: string; readonly at: number }>
  readonly pendingTurnRecalledIdsBySession: Map<SessionId, readonly MemoryId[]>
  readonly turnAdoptionSignals: Map<SessionId, TurnAdoptionSignal>
  readonly sessionRecallTexts: Map<SessionId, Map<number, readonly string[]>>
  readonly hydratedRecallSessions: Set<SessionId>
  readonly recordRecallCache: (sessionId: SessionId, seq: number, texts: readonly string[]) => void
  readonly recordSessionSearchHits: (sessionId: SessionId, ids: readonly MemoryId[]) => void
  readonly addHelpfulCandidates: (sessionId: SessionId, ids: readonly MemoryId[]) => void
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
}

async function extractRecentlyRecalledTexts(
  params: Pick<
    RegisterPreStepHookParams,
    'ctx' | 'pluginName' | 'sessionRecallTexts' | 'hydratedRecallSessions' | 'recordRecallCache'
  >,
  agent: Agent,
  messages: readonly RecallMessageLike[],
  combinedSignal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const { ctx, pluginName, sessionRecallTexts, hydratedRecallSessions, recordRecallCache } = params
  const texts = new Set<string>()
  let inspected = 0
  const nodes = agent.session.surface.nodes
  if (nodes.length > 0 && !hydratedRecallSessions.has(agent.session.id)) {
    hydratedRecallSessions.add(agent.session.id)
    const query = ctx.get('sessionQuery'), lastSeq = nodes[nodes.length - 1]
    if (query !== undefined && lastSeq !== undefined) {
      try {
        const window = await query.readEvent(
          { sessionId: agent.session.id, seq: lastSeq, before: Math.min(200, Number(lastSeq)) }, combinedSignal,
        )
        for (const ev of window.events) {
          if (ev.type !== 'user/message') continue
          const extracted = extractRecallTexts(ctx, ev.data, pluginName)
          if (extracted !== undefined) recordRecallCache(agent.session.id, Number(ev.seq), extracted)
        }
      } catch (readError) {
        ctx.logger.debug('avenlo-memory: sessionQuery recall hydration fallback: %s', readError)
      }
    }
  }
  const cached = sessionRecallTexts.get(agent.session.id)
  if (cached !== undefined && cached.size > 0) {
    for (let idx = nodes.length - 1; idx >= 0 && inspected < 64; idx -= 1) {
      const cachedTexts = nodes[idx] === undefined ? undefined : cached.get(Number(nodes[idx]))
      if (cachedTexts === undefined) continue
      inspected += 1
      for (const item of cachedTexts) texts.add(item)
    }
  }
  for (let idx = messages.length - 1; idx >= 0 && inspected < 64; idx -= 1) {
    const message = messages[idx]
    const extracted = message === undefined ? undefined : extractRecallTexts(ctx, message, pluginName)
    if (extracted === undefined) continue
    inspected += 1
    for (const item of extracted) texts.add(item)
  }
  return texts
}

type PendingSubagentDelta = {
  readonly agent: Agent
  readonly messageId: string
  readonly markSnapshotInjected: boolean
  readonly addedProjectedIds: readonly MemoryId[]
  readonly clearedInvalidatedIds: readonly MemoryId[]
  readonly clearedRevokedByForgetIds: readonly MemoryId[]
}

function handleSubagentPreStep(
  ctx: Context,
  store: MemoryStore,
  pluginName: 'avenlo-memory',
  agent: Agent,
  decision: Extract<PreStepDecision, { kind: 'enter' }>,
  subProj: SubagentProjection,
  pendingSubagentDeltaCommits: Map<SessionId, PendingSubagentDelta>,
): PreStepDecision {
  pendingSubagentDeltaCommits.delete(agent.session.id)
  const extraBlocks: string[] = []
  let markSnapshotInjected = false
  const addedProjectedIds: MemoryId[] = []
  if (!subProj.snapshotInjected) {
    if (agent.session.inheritedEventCount === 0) {
      try {
        const rootView = store.applySessionPolicyToView(memoryView(ctx, subProj.rootSessionId))
        if (rootView.lens !== 'incognito') {
          const snap = renderSubagentWorkspaceSnapshot(store, rootView, 2048)
          if (snap.text.length > 0) {
            addedProjectedIds.push(...snap.projectedIds)
            extraBlocks.push(snap.text)
            markSnapshotInjected = true
          } else {
            subProj.snapshotInjected = true
          }
        } else {
          subProj.snapshotInjected = true
        }
      } catch (error) {
        ctx.logger.debug('avenlo-memory: subagent workspace snapshot skipped: %s', error)
        subProj.snapshotInjected = true
      }
    } else {
      subProj.snapshotInjected = true
    }
  }
  const clearedInvalidatedIds = subProj.invalidatedIds.size > 0 ? [...subProj.invalidatedIds] : []
  const clearedRevokedByForgetIds = subProj.revokedByForget.size > 0 ? [...subProj.revokedByForget] : []
  if (clearedInvalidatedIds.length > 0) {
    const escapedRevoked = clearedInvalidatedIds.map(id => escapeXmlAngles(id))
    extraBlocks.push(
      `<memory_invalidation>\n以下先前参考的工作区记忆已被用户撤销或更改，请勿继续作为约束依据：${escapedRevoked.join(', ')}\n</memory_invalidation>`,
    )
  }
  if (extraBlocks.length === 0) return decision
  const injectedMessage = createUserMessage({
    content: [{ type: 'text', text: extraBlocks.join('\n') }],
    source: { kind: pluginName, form: 'notice', summary: 'subagent workspace memory snapshot' },
  })
  if (markSnapshotInjected || clearedInvalidatedIds.length > 0 || clearedRevokedByForgetIds.length > 0) {
    pendingSubagentDeltaCommits.set(agent.session.id, {
      agent,
      messageId: injectedMessage.id,
      markSnapshotInjected,
      addedProjectedIds,
      clearedInvalidatedIds,
      clearedRevokedByForgetIds,
    })
  }
  return {
    ...decision,
    messages: [...decision.messages, injectedMessage],
  }
}

/**
 * 在 Cordis 上下文注册 `agent/pre-step` 记忆增量与按轮动态召回注入钩子。
 * @param params - 插件运行状态与回调依赖集合。
 */
export function registerMemoryPreStepHook(params: RegisterPreStepHookParams): void {
  const {
    ctx, store, pluginName, lifetimeSignal, maxRecentBytes, getVisibleSeqs, syncWorkspaceAnchors,
    subagentProjections, rootCoreProjections, pendingRootDeltaCommits, lastZeroHitPreRecall,
    pendingTurnRecalledIdsBySession, turnAdoptionSignals, recordSessionSearchHits, addHelpfulCandidates, trackInFlight,
  } = params
  const pendingSubagentDeltaCommits = new Map<SessionId, PendingSubagentDelta>()

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return
    const pending = pendingSubagentDeltaCommits.get(session.id)
    if (pending === undefined || pending.messageId !== event.data.id) return
    pendingSubagentDeltaCommits.delete(session.id)
    const subProj = subagentProjections.get(pending.agent)
    if (subProj === undefined) return
    if (pending.markSnapshotInjected) subProj.snapshotInjected = true
    for (const id of pending.addedProjectedIds) subProj.projectedIds.add(id)
    for (const id of pending.clearedInvalidatedIds) subProj.invalidatedIds.delete(id)
    for (const id of pending.clearedRevokedByForgetIds) subProj.revokedByForget.delete(id)
  }, { global: true })

  ctx.on('session/disposed', (session) => {
    pendingSubagentDeltaCommits.delete(session.id)
  }, { global: true })

  ctx.effect(() => () => {
    pendingSubagentDeltaCommits.clear()
  })

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted || lifetimeSignal.aborted) return decision
    const subProj = subagentProjections.get(agent)
    if (subProj !== undefined) {
      return handleSubagentPreStep(ctx, store, pluginName, agent, decision, subProj, pendingSubagentDeltaCommits)
    }
    if (!isLiveNonSubagentRoot(ctx.get('agents'), agent)) return decision
    store.notifyTurnStart()

    syncWorkspaceAnchors()
    const syncedOnEntry = await store.syncIfStaleOnDisk({ readOnly: true }).then(
      () => true,
      (error: unknown) => {
        if (!signal.aborted && !lifetimeSignal.aborted && !isAbortError(error)) {
          ctx.logger.debug('avenlo-memory: pre-step disk sync probe skipped: %s', error)
        }
        return false
      },
    )
    const visibleSeqs = getVisibleSeqs(agent.session)
    const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
    const currentLens: SessionMemoryLens = view.lens ?? 'full'

    let latestUserText = ''
    let latestUserMsgId: string | undefined
    const priorUserTexts: string[] = []
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      const message = messages[idx] as TextMessageLike | undefined
      if (message === undefined || isSkydiveContinuation(message.source)) continue
      const srcKind = message.source.kind, msgId = readMessageId(message.id)
      const extracted = srcKind === 'avenlo-voice' && msgId !== undefined
        ? (() => {
          const asr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(agent.session.id, msgId)?.trim()
          return asr && asr.length > 0 ? asr : undefined
        })()
        : (srcKind === 'user' || srcKind === 'avenlo-pet') && !('principal' in message.source && message.source.principal !== undefined)
          ? joinNonCompanionText(message.content)
          : undefined
      if (extracted === undefined) continue
      if (latestUserText.length === 0) {
        latestUserText = extracted
        latestUserMsgId = msgId
      } else {
        priorUserTexts.push(sliceSafeUtf16(extracted, 120))
        if (priorUserTexts.length >= 2) break
      }
    }

    const currentWorkspaceKey = view.workspaceId === undefined ? undefined : String(view.workspaceId)
    const rawRootProj = rootCoreProjections.get(agent.session.id)
    const rootProj = rawRootProj !== undefined
      && rawRootProj.replaceGeneration === agent.session.surface.replaceGeneration
      && rawRootProj.workspaceId === currentWorkspaceKey
      && rawRootProj.maxRecentBytes === maxRecentBytes ? rawRootProj : undefined
    pendingRootDeltaCommits.delete(agent.session.id)

    let policyBlock = ''
    if (
      rootProj !== undefined
      && rootProj.announcedLens !== currentLens
      && (rootProj.baselineCommitted || rootProj.announcedLens === 'incognito')
    ) {
      rootProj.announcedLens = currentLens
      policyBlock = LENS_POLICY_BLOCKS[currentLens]
    }
    const deltaState = rootProj === undefined || currentLens === 'incognito'
      ? {
        invalidationBlock: '', coreUpdateBlock: '', coreUpdateEntries: [],
        effectiveDeliveredIds: new Set<MemoryId>(), effectiveTruncatedIds: new Set<MemoryId>(),
        pendingRemovedIds: [] as MemoryId[], pendingClearedInvalidationIds: [] as MemoryId[],
        pendingAddedEntries: [],
      }
      : buildRootCorePreStepDeltas({
        store, sessionId: agent.session.id, visibleSeqs, view, maxRecentBytes, latestUserText,
        rootProj, maxInvalidationDelta: MAX_INVALIDATION_DELTA, maxCoreUpdateDelta: MAX_CORE_UPDATE_DELTA,
      })
    const {
      invalidationBlock, effectiveDeliveredIds, effectiveTruncatedIds,
      pendingRemovedIds, pendingClearedInvalidationIds, pendingAddedEntries,
    } = deltaState
    const hasActiveKbTurn = getOptionalAvenloKnowledge(ctx)?.hasActiveKbTurnContext?.(String(agent.session.id)) === true
    const surfaceMessages = agent.session.deriveMessages()
    const recentlyFailedTools = extractRecentlyFailedToolsFromMessages(
      surfaceMessages.length > 0 ? surfaceMessages : messages,
    )
    const pitfallExcludeIds = new Set<MemoryId>(
      recentlyFailedTools.length > 0 ? [] : (rootProj?.deliveredCoreIds ?? []),
    )
    if (view.mutedIds !== undefined) for (const mutedId of view.mutedIds) pitfallExcludeIds.add(mutedId)
    const approvedRecords = currentLens === 'incognito' ? [] : store.listApproved(view)
    const pitfallGuidance = currentLens === 'incognito'
      ? { block: '', ids: [] as readonly MemoryId[] }
      : buildPitfallGuidanceDelta({
        lens: currentLens,
        query: latestUserText,
        recentlyFailedTools,
        approvedRecords,
        excludeIds: pitfallExcludeIds,
        hasWorkspace: view.workspaceId !== undefined,
        isPinned: id => store.isPinned(id),
        utilityScoreOf: id => store.utilityScoreOf(id),
        isCodeDrifted: rec => store.isRecordCodeDrifted(rec),
        circuitBreakScore: AUTO_RECALL_CIRCUIT_BREAK_SCORE,
      })
    const pitfallIdSet = new Set<MemoryId>(pitfallGuidance.ids)
    const dedupedCoreUpdateEntries = pitfallIdSet.size > 0
      ? deltaState.coreUpdateEntries.filter(entry => !pitfallIdSet.has(entry.id))
      : deltaState.coreUpdateEntries
    const dedupedCoreUpdateBlock = pitfallIdSet.size === 0
      ? deltaState.coreUpdateBlock
      : dedupedCoreUpdateEntries.length === 0
        ? ''
        : `<memory_update>\n${CORE_UPDATE_HEADER}\n${dedupedCoreUpdateEntries.map(e => e.line).join('\n')}\n</memory_update>`
    const filteredCoreUpdate = hasActiveKbTurn && dedupedCoreUpdateEntries.length > 0
      ? filterCoreUpdateEntriesForActiveKbTurn({
        entries: dedupedCoreUpdateEntries,
        getRecord: id => store.get(id, view),
        isPinned: id => store.isPinned(id),
        utilityScoreOf: id => store.utilityScoreOf(id),
      })
      : { entries: dedupedCoreUpdateEntries, block: dedupedCoreUpdateBlock }
    const coreUpdateEntries = filteredCoreUpdate.entries
    const coreUpdateBlock = filteredCoreUpdate.block
    const filteredCoreUpdateIdSet = new Set<MemoryId>(coreUpdateEntries.map(entry => entry.id))
    const kbDroppedCoreIds = new Set<MemoryId>()
    if (hasActiveKbTurn) {
      for (const entry of dedupedCoreUpdateEntries) {
        if (!filteredCoreUpdateIdSet.has(entry.id)) {
          kbDroppedCoreIds.add(entry.id)
          effectiveDeliveredIds.delete(entry.id)
        }
      }
    }

    let studyDue = '', v3Block = ''
    let recallExecuted = false, rawRecalledBlock = ''
    let rawRecalledIds: readonly MemoryId[] = []
    const combinedSignal = AbortSignal.any([signal, lifetimeSignal])
    if (shouldRunPreStepRecall(currentLens, latestUserText)) {
      const recallQuery = priorUserTexts.length > 0 && latestUserText.length < 180
        ? sliceSafeUtf16(`${latestUserText} ${priorUserTexts.reverse().join(' ')}`, 400)
        : latestUserText
      const recentRecalled = await extractRecentlyRecalledTexts(params, agent, messages, combinedSignal)
      const recallLimit = store.getHarnessKnobs(inferRecallQueryDomain(recallQuery)).recommendedLimit
      const nonTruncatedDelivered = new Set<MemoryId>()
      for (const id of effectiveDeliveredIds) if (!effectiveTruncatedIds.has(id)) nonTruncatedDelivered.add(id)
      for (const id of pitfallGuidance.ids) nonTruncatedDelivered.add(id)
      if (view.mutedIds !== undefined) for (const mutedId of view.mutedIds) nonTruncatedDelivered.add(mutedId)
      const recalledOutcome = await store.renderRecalledContextAsyncDetailed(
        agent.session.id, visibleSeqs, recallQuery, view, undefined, recallLimit, maxRecentBytes, combinedSignal,
        recentRecalled.size === 0 ? undefined : recentRecalled,
        rootProj?.baselineCommitted === true || nonTruncatedDelivered.size > 0 ? nonTruncatedDelivered : undefined,
        syncedOnEntry ? { skipSyncProbe: true } : undefined,
      )
      recallExecuted = true
      rawRecalledBlock = recalledOutcome.text
      rawRecalledIds = recalledOutcome.ids
      if (hasActiveKbTurn && rawRecalledBlock.length > 0) {
        const trimmedKbRecall = trimPreRecallForActiveKbTurn({
          recalledBlock: rawRecalledBlock,
          recalledIds: rawRecalledIds,
          topScore: recalledOutcome.topScore,
          getRecord: id => store.get(id, view),
          isPinned: id => store.isPinned(id),
          utilityScoreOf: id => store.utilityScoreOf(id),
        })
        rawRecalledBlock = trimmedKbRecall.block
        rawRecalledIds = trimmedKbRecall.ids
      }
      studyDue = (isStudyMemoryText(latestUserText) || /复习|复测|抽查|学习进度|薄弱|错题|测验|背诵/u.test(latestUserText))
        ? store.renderDueStudyContext(view, 3) : ''

      const directHits = rawRecalledIds
        .map(id => store.getVisibleRecordIncludingHistorical(id, view))
        .filter((rec): rec is MemoryRecord => rec !== undefined)
      const inContextIds = directHits.length === 0 || detectPersonalFactQuery(latestUserText)
        ? collectInContextEpistemicIds({
          sessionId: agent.session.id,
          visibleSeqs,
          approvedRecords,
          deliveredCoreIds: effectiveDeliveredIds,
          deliveredRecalledIds: rootProj?.deliveredRecalledIds,
          recentRecalledTexts: recentRecalled,
        })
        : undefined
      const activeCorpusSize = approvedRecords.length
      const coreMatches = inContextIds !== undefined
        ? matchDeliveredCoreRecords(store, inContextIds, view, latestUserText, 4, activeCorpusSize)
        : []
      const directHitIds = new Set(directHits.map(record => record.id))
      const gateHits = directHits.length > 0
        ? [...directHits, ...coreMatches.filter(record => !directHitIds.has(record.id))]
        : coreMatches
      const groundedContextHit = coreMatches.length > 0
      const personalFactEvidence = gateHits.some(record => hasPersonalFactRecallEvidence(record.text, latestUserText))
      const hitContradictions = gateHits.length >= 2 ? detectScopedHitContradictions(gateHits) : []
      const workspaceName = resolvePreStepWorkspaceName(store, view)
      const turnId = resolvePreStepTurnId(latestUserMsgId, turnAdoptionSignals.get(agent.session.id)?.turn)
      const v3Enrichment = await runPreStepV3EnrichmentWithDeferredProspective({
        store, userText: latestUserText, hits: gateHits, contradictions: hitContradictions,
        readOnly: isAgentInReadOnlyPlanMode(ctx, agent), sessionId: agent.session.id, view,
        recalledOutcome, personalFactEvidence, corpusSize: activeCorpusSize, groundedContextHit,
        ...pickDefined({ turnId, workspaceName }),
      })
      v3Block = v3Enrichment.block
      if (v3Enrichment.epistemic.status === 'LOW_EVIDENCE_ABSTAIN' || v3Enrichment.epistemic.status === 'FORGOTTEN_TOMBSTONE') {
        rawRecalledBlock = ''
        rawRecalledIds = []
      } else if (groundedContextHit && rawRecalledIds.length > 0) {
        const directPersonalEvidence = directHits.some(record => hasPersonalFactRecallEvidence(record.text, latestUserText))
        const directAbstain = resolvePreStepAbstainScore(recalledOutcome, {
          personalFactEvidence: directPersonalEvidence,
          corpusSize: activeCorpusSize,
        })
        if (
          directAbstain.topHitScore !== undefined
          && directAbstain.minHitScore !== undefined
          && directAbstain.topHitScore < directAbstain.minHitScore
        ) {
          rawRecalledBlock = ''
          rawRecalledIds = []
        }
      }
    }
    const budgeted = budgetDynamicPreStepBlocks<MemoryId>({
      coreUpdateBlock,
      coreUpdateEntries,
      recalledBlock: rawRecalledBlock,
      recalledIds: rawRecalledIds,
      studyDueBlock: studyDue,
      v3Block,
    })
    if (recallExecuted) {
      const actualKeptIds = budgeted.recalledBlock.length === 0 ? [] : budgeted.keptRecalledIds
      if (budgeted.recalledBlock.length === 0) {
        lastZeroHitPreRecall.set(agent.session.id, { query: latestUserText, at: Date.now() })
      } else {
        lastZeroHitPreRecall.delete(agent.session.id)
        if (actualKeptIds.length > 0) {
          if (rootProj !== undefined) for (const id of actualKeptIds) rootProj.deliveredRecalledIds.add(id)
          recordSessionSearchHits(agent.session.id, actualKeptIds)
          touchLruMap(pendingTurnRecalledIdsBySession, agent.session.id, actualKeptIds.slice(0, 5), 256)
          const readOnlyStep = isAgentInReadOnlyPlanMode(ctx, agent)
          if (!readOnlyStep) addHelpfulCandidates(agent.session.id, actualKeptIds)
          schedulePreStepUsagePromotion({
            ctx, store, ids: actualKeptIds, view, signal: combinedSignal, readOnly: readOnlyStep,
            skipShortTermPromotion: true, trackInFlight,
          })
        }
      }
    }

    if (pitfallGuidance.ids.length > 0) {
      const readOnlyStep = isAgentInReadOnlyPlanMode(ctx, agent)
      if (rootProj !== undefined) for (const id of pitfallGuidance.ids) rootProj.deliveredRecalledIds.add(id)
      recordSessionSearchHits(agent.session.id, pitfallGuidance.ids)
      const prevPending = pendingTurnRecalledIdsBySession.get(agent.session.id) ?? []
      touchLruMap(
        pendingTurnRecalledIdsBySession,
        agent.session.id,
        [...new Set([...pitfallGuidance.ids, ...prevPending])].slice(0, 5),
        256,
      )
      if (!readOnlyStep) addHelpfulCandidates(agent.session.id, pitfallGuidance.ids)
    }

    const coreDeltaInner = [invalidationBlock, budgeted.coreUpdateBlock, pitfallGuidance.block].filter(Boolean).join('\n')
    const memoryDeltaBlock = coreDeltaInner.length > 0 ? `<memory_delta>\n${coreDeltaInner}\n</memory_delta>` : ''
    const injectedText = [
      policyBlock,
      memoryDeltaBlock,
      budgeted.recalledBlock,
      budgeted.studyDueBlock,
      budgeted.v3Block,
    ].filter(Boolean).join('\n')
    if (injectedText.length === 0) return decision
    const injectedMessage = createUserMessage({
      content: [{ type: 'text', text: injectedText }],
      source: budgeted.recalledBlock.length > 0
        ? { kind: pluginName, form: 'recall' } : { kind: pluginName, form: 'notice', summary: 'root core memory delta' },
    })
    const coreUpdateIdSet = new Set<MemoryId>(deltaState.coreUpdateEntries.map(entry => entry.id))
    const keptCoreUpdateIdSet = new Set<MemoryId>([...budgeted.keptCoreUpdateIds, ...pitfallIdSet])
    const deliveredAddedEntries = pendingAddedEntries.filter(
      entry => !kbDroppedCoreIds.has(entry.id) && (!coreUpdateIdSet.has(entry.id) || keptCoreUpdateIdSet.has(entry.id)),
    )
    const hasPendingRootDelta = pendingRemovedIds.length > 0
      || pendingClearedInvalidationIds.length > 0
      || deliveredAddedEntries.length > 0
    if (rootProj !== undefined && hasPendingRootDelta) {
      pendingRootDeltaCommits.set(agent.session.id, {
        messageId: injectedMessage.id, replaceGeneration: rootProj.replaceGeneration,
        workspaceId: rootProj.workspaceId, maxRecentBytes: rootProj.maxRecentBytes,
        removedIds: pendingRemovedIds, clearedInvalidationIds: pendingClearedInvalidationIds,
        addedEntries: deliveredAddedEntries,
      })
    }
    const skillStartIdx = decision.messages.findIndex(m => (m.source.kind as string) === 'skill-invocation')
    return {
      ...decision,
      messages: skillStartIdx === -1
        ? [...decision.messages, injectedMessage]
        : [...decision.messages.slice(0, skillStartIdx), injectedMessage, ...decision.messages.slice(skillStartIdx)],
    }
  })
}

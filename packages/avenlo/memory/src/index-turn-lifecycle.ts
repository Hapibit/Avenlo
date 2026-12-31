/**
 * `avenlo-memory` 会话事件流、压缩巩固调度、自主恢复草稿、工具注册与子代理权限隔离生命周期。
 * Strictly acyclic: never imports `index.ts`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { isAvenloStudyPreset } from '@deepseek-ai/dsh-avenlo-contracts'
import { SessionId, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import type { MemoryHost } from './approval.ts'
import { isUserCorrectionOrDissatisfaction } from './confirmation-policy.ts'
import { experienceCandidates } from './experience.ts'
import { registerExperienceTools } from './experience-tools.ts'
import {
  applyCommittedRootDelta, evaluateAndSettleTurnAdoptionFeedback, extractRecallTexts, isAgentInReadOnlyPlanMode,
  MAX_FALLBACK_OBSERVED_EVENTS, PendingToolCueTracker, resolvePreStepTurnId, seedForkSubagentPrivacy,
  type PendingRootDelta, type RootCoreProjection,
} from './index-prestep-helpers.ts'
import {
  findLiveRoot, isCompanionSilent, joinNonCompanionText, readMessageId,
  type ObserveSessionFn, type SubagentProjection, type TurnAdoptionSignal,
} from './index-services.ts'
import { errorMessage, pickDefined, touchLruMap, touchLruSet } from './internal-helpers.ts'
import { isKbEchoForSession } from './procedural-skill-lifecycle.ts'
import { runPostTurnMemoryExtraction, type PostTurnToolRecoveryTrace } from './post-turn-extractor.ts'
import { consolidateCues } from './remote.ts'
import { CausalOutcomeTracker } from './retrieval-harness.ts'
import { isOwnerSource, isSkydiveContinuation, isSkydiveCueSession } from './sources.ts'
import type { MemoryStore } from './store.ts'
import {
  CODE_EXEC_EXFIL_TOOL_RE, EXTERNAL_TAINT_TOOL_RE, isCleanSameRootAgentMessage, isLiveNonSubagentRoot,
  registerSubagentMemoryProposeTool, resolveRootSessionId, SHELL_EXEC_TOOL_RE,
} from './subagent-bridge.ts'
import { registerMemoryTools } from './tools.ts'
import type { MemoryId, MemoryRecallStrategy } from './types.ts'
import { memoryView } from './workspace.ts'

const COMPACTION_CONSOLIDATE_DEBOUNCE_MS = 1200
const COMPACTION_CONSOLIDATE_RETRY_MS = 3000
const MAX_COMPACTION_CONSOLIDATE_ATTEMPTS = 3
const MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS = 2
const MUTATING_WORKSPACE_TOOL_RE =
  /(?:write|edit|patch|delete|remove|unlink|rename|move|create|apply_edits|shell|bash|exec|run_command|run_code)/iu
const SUBAGENT_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'read', 'read_file', 'read_image', 'glob', 'grep', 'ls', 'list_dir',
  'avenlo_memory_search', 'avenlo_memory_index', 'avenlo_kb_search', 'session_search', 'session_list',
])

/** 注册会话/轮次事件与 Agent 工具安装生命周期所需的依赖集合。 */
export interface RegisterTurnLifecycleParams {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly host: MemoryHost
  readonly pluginName: string
  readonly lifetimeSignal: AbortSignal
  readonly observe: ObserveSessionFn
  readonly getVisibleSeqs: (session: Agent['session']) => ReadonlySet<number>
  readonly getRecallStrategy: () => MemoryRecallStrategy
  readonly readBailianKey: () => Promise<string | undefined>
  readonly refreshDigest: () => void
  readonly syncWorkspaceAnchors: () => void
  readonly scheduleVectorWarmup: () => void
  readonly scheduleModelIndexWarmup: () => void
  readonly scheduleInitialWarmupOnce: () => void
  readonly preemptModelIndexWarmup: () => void
  readonly recordRecallCache: (sessionId: SessionId, seq: number, texts: readonly string[]) => void
  readonly recordSessionSearchHits: (sessionId: SessionId, ids: readonly MemoryId[]) => void
  readonly addHelpfulCandidates: (sessionId: SessionId, ids: readonly MemoryId[]) => void
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
  readonly subagentProjections: Map<Agent, SubagentProjection>
  readonly rootCoreProjections: Map<SessionId, RootCoreProjection>
  readonly pendingRootDeltaCommits: Map<SessionId, PendingRootDelta>
  readonly lastZeroHitPreRecall: Map<SessionId, { readonly query: string; readonly at: number }>
  readonly recentSearchHitsBySession: Map<SessionId, Set<MemoryId>>
  readonly lastTurnRecalledIdsBySession: Map<SessionId, readonly MemoryId[]>
  readonly pendingTurnRecalledIdsBySession: Map<SessionId, readonly MemoryId[]>
  readonly turnHelpfulCandidates: Map<SessionId, Set<MemoryId>>
  readonly turnAdoptionSignals: Map<SessionId, TurnAdoptionSignal>
  readonly taintedSessions: Set<string>
  readonly trustedRelayMsgIds: Set<string>
  readonly liveObservedEvents: Map<SessionId, SessionEvent[]>
  readonly overflowedObservedSessions: Set<SessionId>
  readonly sessionRecallTexts: Map<SessionId, Map<number, readonly string[]>>
  readonly hydratedRecallSessions: Set<SessionId>
}

/**
 * 注册会话创建/销毁、事件流、压缩巩固、自主恢复草稿及 Agent 工具安装生命周期，并返回清理句柄。
 * @param params - 生命周期运行状态与回调依赖集合。
 * @returns 供插件卸载阶段调用的中止与状态清理回调。
 */
export async function registerMemoryTurnLifecycle(params: RegisterTurnLifecycleParams): Promise<{
  readonly abortSessionControllers: () => void
  readonly clearLifecycleState: () => void
}> {
  const {
    ctx, store, host, pluginName, lifetimeSignal, observe, getVisibleSeqs, getRecallStrategy, readBailianKey,
    refreshDigest, syncWorkspaceAnchors, scheduleVectorWarmup, scheduleModelIndexWarmup, scheduleInitialWarmupOnce,
    preemptModelIndexWarmup, recordRecallCache, recordSessionSearchHits, addHelpfulCandidates, trackInFlight,
    subagentProjections, rootCoreProjections, pendingRootDeltaCommits, lastZeroHitPreRecall,
    recentSearchHitsBySession, lastTurnRecalledIdsBySession, pendingTurnRecalledIdsBySession, turnHelpfulCandidates,
    turnAdoptionSignals, taintedSessions, trustedRelayMsgIds, liveObservedEvents, overflowedObservedSessions,
    sessionRecallTexts, hydratedRecallSessions,
  } = params

  const pendingCompactionConsolidations = new Map<SessionId, { attempts: number }>()
  const compactionTimers = new Map<SessionId, ReturnType<typeof setTimeout>>()
  const pendingShadows = new Map<SessionId, Set<number>>()
  const causalTracker = new CausalOutcomeTracker()
  const pendingMutatingToolCalls = new Set<string>()
  const pendingToolCues = new PendingToolCueTracker()
  const autonomousRecoveryDraftsBySession = new Map<SessionId, number>()
  const autonomousRecoveryQueueBySession = new Map<SessionId, Promise<void>>()
  const autonomousRecoveryAbortBySession = new Map<SessionId, AbortController>()

  const isDisposed = (): boolean => lifetimeSignal.aborted
  const report = (error: unknown): void => {
    ctx.logger.warn(`avenlo-memory: 近期写入失败，未重做业务：${errorMessage(error)}`)
  }
  const clearCompactionConsolidation = (sessionId: SessionId): void => {
    pendingCompactionConsolidations.delete(sessionId)
    const timer = compactionTimers.get(sessionId)
    if (timer !== undefined) { clearTimeout(timer); compactionTimers.delete(sessionId) }
  }
  const invalidateLivenessForSession = (sessionId: SessionId): void => {
    let wsId: WorkspaceId | undefined
    try { wsId = memoryView(ctx, sessionId).workspaceId } catch (error) {
      ctx.logger.debug('avenlo-memory: workspace root unavailable for liveness invalidation (%s): %s', sessionId, error)
    }
    store.invalidateCodeLivenessCache(store.resolveWorkspaceRoot(wsId))
  }
  const sessionCollections: { clear(): void; delete(id: SessionId): unknown }[] = [
    liveObservedEvents, overflowedObservedSessions, pendingShadows, sessionRecallTexts, hydratedRecallSessions,
    rootCoreProjections, pendingRootDeltaCommits, lastZeroHitPreRecall, recentSearchHitsBySession,
    lastTurnRecalledIdsBySession, pendingTurnRecalledIdsBySession, turnHelpfulCandidates, turnAdoptionSignals,
    taintedSessions, autonomousRecoveryDraftsBySession, autonomousRecoveryQueueBySession,
  ]
  const acquireSessionGuard = (controllers: Map<SessionId, AbortController>, sessionId: SessionId, guardErrorPrefix: string) => {
    let ctrl = controllers.get(sessionId)
    if (ctrl === undefined || ctrl.signal.aborted) { ctrl = new AbortController(); controllers.set(sessionId, ctrl) }
    const guardAbort = ctrl
    const combinedSignal = AbortSignal.any([lifetimeSignal, guardAbort.signal])
    const assertLive = (): void => {
      if (lifetimeSignal.aborted || guardAbort.signal.aborted) throw new Error(`${guardErrorPrefix} (session closed)`)
      const liveRootNow = findLiveRoot(ctx, sessionId)
      if (liveRootNow === undefined || isAgentInReadOnlyPlanMode(ctx, liveRootNow) || taintedSessions.has(sessionId)) {
        throw new Error(`${guardErrorPrefix} (live guard)`)
      }
    }
    return { combinedSignal, assertLive }
  }

  const trySettleSubagentProposals = (rootSessionId: SessionId, excludeAgent?: Agent): void => {
    if (lifetimeSignal.aborted || findLiveRoot(ctx, rootSessionId) === undefined) return
    if (store.listPendingSubagentProposals(rootSessionId).length === 0) return
    const agents = ctx.get('agents')
    for (const [candidate, proj] of subagentProjections.entries()) {
      if (candidate !== excludeAgent && proj.rootSessionId === rootSessionId
        && (agents === undefined || agents.get(candidate.id) === candidate) && candidate.status !== 'idle') return
    }
    try {
      void trackInFlight(store.settleSubagentProposals(rootSessionId, memoryView(ctx, rootSessionId), lifetimeSignal).catch(report))
    } catch (error) {
      ctx.logger.debug('avenlo-memory: subagent proposal settle view unavailable (%s): %s', rootSessionId, error)
    }
  }

  const scheduleCompactionConsolidation = (sessionId: SessionId, delayMs = COMPACTION_CONSOLIDATE_DEBOUNCE_MS): void => {
    if (lifetimeSignal.aborted || !pendingCompactionConsolidations.has(sessionId)) return
    const existing = compactionTimers.get(sessionId)
    if (existing !== undefined) { clearTimeout(existing); compactionTimers.delete(sessionId) }
    const timer = setTimeout(() => {
      if (compactionTimers.get(sessionId) === timer) compactionTimers.delete(sessionId)
      if (!lifetimeSignal.aborted) void trackInFlight(runPendingCompactionConsolidation(sessionId))
    }, delayMs)
    timer.unref()
    compactionTimers.set(sessionId, timer)
  }

  const runPendingCompactionConsolidation = async (sessionId: SessionId): Promise<void> => {
    const state = pendingCompactionConsolidations.get(sessionId)
    if (lifetimeSignal.aborted || state === undefined) return
    const liveRoot = findLiveRoot(ctx, sessionId)
    const voiceBucketSessionId = SessionId(`avenlo-pet:voice:${sessionId}`)
    const hasMainCues = store.listUnconsolidatedCues(sessionId).length > 0
    const hasVoiceCues = store.listUnconsolidatedCues(voiceBucketSessionId).length > 0
    if (liveRoot === undefined || (!hasMainCues && !hasVoiceCues)) {
      clearCompactionConsolidation(sessionId)
      return
    }
    const retryOrDrop = (): void => {
      if (lifetimeSignal.aborted) return
      const nextAttempts = state.attempts + 1
      if (nextAttempts >= MAX_COMPACTION_CONSOLIDATE_ATTEMPTS) { clearCompactionConsolidation(sessionId); return }
      pendingCompactionConsolidations.set(sessionId, { attempts: nextAttempts })
      scheduleCompactionConsolidation(sessionId, COMPACTION_CONSOLIDATE_RETRY_MS)
    }
    if (liveRoot.status === 'running') return
    if (
      liveRoot.inbox.nextTurn.length + liveRoot.inbox.nextStep.length > 0
      || isCompanionSilent(ctx) || ctx.get('avenloVoicePresence')?.hasActiveCall() === true
    ) { retryOrDrop(); return }
    try {
      const targets = [...(hasMainCues ? [sessionId] : []), ...(hasVoiceCues ? [voiceBucketSessionId] : [])]
      let shouldRetry = false
      for (const targetId of targets) {
        const result = await trackInFlight(consolidateCues({
          ctx, store, sessionId: targetId, trigger: 'compaction', signal: lifetimeSignal,
          observe, recallStrategy: getRecallStrategy(), trackBackgroundTask: trackInFlight,
        }))
        if (result.skippedReason === 'agent-busy' || result.skippedReason === 'in-flight') {
          shouldRetry = true
          break
        }
      }
      if (shouldRetry) retryOrDrop()
      else clearCompactionConsolidation(sessionId)
    } catch (error) {
      clearCompactionConsolidation(sessionId)
      if (!isDisposed()) report(error)
    }
  }

  ctx.on('session/created', (session) => {
    if (lifetimeSignal.aborted || ctx.get('sessionQuery') !== undefined) return
    if (!liveObservedEvents.has(session.id) && !overflowedObservedSessions.has(session.id)) {
      liveObservedEvents.set(session.id, [])
    }
  }, { global: true })

  ctx.on('session/disposed', (session) => {
    if (lifetimeSignal.aborted) return
    for (const c of sessionCollections) c.delete(session.id)
    // 会话销毁只释放内存态；已持久化的单条忽略列表留给重开后的同一会话恢复。
    store.clearSessionPolicy(session.id, { keepPersistedMuted: true })
    const recoveryCtrl = autonomousRecoveryAbortBySession.get(session.id)
    if (recoveryCtrl !== undefined) {
      recoveryCtrl.abort(new Error('session disposed'))
      autonomousRecoveryAbortBySession.delete(session.id)
    }
    clearCompactionConsolidation(session.id)
    causalTracker.clearSession(session.id)
    const callPrefix = `${session.id}:`
    for (const callKey of [...pendingMutatingToolCalls]) if (callKey.startsWith(callPrefix)) pendingMutatingToolCalls.delete(callKey)
    pendingToolCues.clearSession(session.id)
  }, { global: true })

  const handleUserMessageEvent = (
    session: Parameters<Parameters<typeof ctx.on<'session/event'>>[1]>[0],
    event: Extract<SessionEvent, { type: 'user/message' }>,
  ) => {
    if (isSkydiveContinuation(event.data.source)) return
    const incomingSourceKind: string = event.data.source.kind
    if (incomingSourceKind === 'runtime-context') {
      const proj = rootCoreProjections.get(session.id)
      const expectedBaseline = proj?.frozenBaselineText ?? proj?.frozenCoreText ?? ''
      if (
        proj !== undefined && !proj.baselineCommitted
        && (expectedBaseline.length === 0 || event.data.content.some(b => b.type === 'text' && b.text.includes(expectedBaseline)))
      ) proj.baselineCommitted = true
    }
    const pendingDelta = pendingRootDeltaCommits.get(session.id)
    if (pendingDelta !== undefined && pendingDelta.messageId === event.data.id) {
      pendingRootDeltaCommits.delete(session.id)
      const proj = rootCoreProjections.get(session.id)
      if (proj !== undefined) applyCommittedRootDelta(proj, pendingDelta)
    }
    if (incomingSourceKind === 'subagent' || incomingSourceKind === 'relay') {
      taintedSessions.add(session.id)
    } else if (incomingSourceKind === 'agent-message') {
      const senderSessionId = 'senderSessionId' in event.data.source && typeof event.data.source.senderSessionId === 'string'
        ? event.data.source.senderSessionId : undefined
      const msgId = readMessageId(event.data.id)
      if (isCleanSameRootAgentMessage(ctx.get('agents'), session.id, senderSessionId, taintedSessions, trustedRelayMsgIds, msgId)) {
        if (msgId !== undefined) touchLruSet(trustedRelayMsgIds, msgId, 512)
      } else taintedSessions.add(session.id)
    }
    const recalledFromEvent = extractRecallTexts(ctx, event.data, pluginName)
    if (recalledFromEvent !== undefined) recordRecallCache(session.id, Number(event.seq), recalledFromEvent)

    const liveRoot = findLiveRoot(ctx, session.id)
    if (liveRoot !== undefined && liveRoot.session.isOwnSeq(event.seq)) {
      let userText: string | undefined, ownerInputText: string | undefined
      const msgId = readMessageId(event.data.id)
      if (incomingSourceKind === 'user'
        && !('principal' in event.data.source && event.data.source.principal !== undefined)
        && !('origin' in event.data.source && event.data.source.origin === 'avenlo-qq-owner')) {
        const joined = joinNonCompanionText(event.data.content)
        if (joined !== undefined) {
          userText = joined
          if (event.data.source.kind === 'user' && isOwnerSource(event.data.source)) ownerInputText = joined
        }
      } else if (incomingSourceKind === 'avenlo-pet' && msgId !== undefined
        && !('principal' in event.data.source && event.data.source.principal !== undefined)) {
        const pet = ctx.get('avenloPetPresence')
        const verifiedPet = pet?.verifiedPetTextForMessage?.(session.id, msgId)?.trim()
        if (verifiedPet !== undefined && verifiedPet.length > 0 && !verifiedPet.startsWith('[avenlo-companion:')) {
          userText = verifiedPet; ownerInputText = verifiedPet
        } else if (pet?.isVerifiedPetMessage?.(session.id, msgId) === true) {
          const joined = joinNonCompanionText(event.data.content)
          if (joined !== undefined) { userText = joined; ownerInputText = joined }
        }
      } else if (incomingSourceKind === 'avenlo-voice' && msgId !== undefined) {
        const verifiedAsr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(session.id, msgId)?.trim()
        userText = verifiedAsr
        if (verifiedAsr !== undefined && verifiedAsr.length > 0) ownerInputText = verifiedAsr
      }
      if (ownerInputText !== undefined && lastTurnRecalledIdsBySession.has(session.id)) {
        const recalledBatch = lastTurnRecalledIdsBySession.get(session.id)
        lastTurnRecalledIdsBySession.delete(session.id)
        if (recalledBatch !== undefined && recalledBatch.length > 0 && isUserCorrectionOrDissatisfaction(ownerInputText)) {
          const readOnly = isAgentInReadOnlyPlanMode(ctx, liveRoot)
          const lowerCorrection = ownerInputText.normalize('NFKC').toLowerCase()
          const matchedIds = recalledBatch.filter((id) => {
            const rec = store.get(id)
            if (rec === undefined) return false
            const recTokens = rec.text.normalize('NFKC').toLowerCase().match(/[a-z0-9_+#.-]{2,}|[\u4e00-\u9fff]{2}/gu) ?? []
            return recTokens.some(tok => lowerCorrection.includes(tok))
          })
          if (matchedIds.length > 0) {
            store.recordRetrievalFeedback(
              {
                kind: 'causal_regression',
                recordIds: [...recalledBatch],
                adoptedRecordIds: matchedIds,
              },
              { readOnly },
            )
          } else {
            store.recordRetrievalFeedback(
              { kind: 'correction_after_recall', recordIds: [...recalledBatch] },
              { readOnly },
            )
          }
        }
      }
      if (userText !== undefined && userText.length > 0 && !isSkydiveCueSession(session.id)) {
        const curSignal = turnAdoptionSignals.get(session.id)
        if (curSignal !== undefined) curSignal.userText = userText
        if (!isKbEchoForSession(ctx, String(session.id), userText)) {
          const viewWs = memoryView(ctx, session.id).workspaceId
          void trackInFlight(store.recordUserCue(session.id, event.seq, userText).then((added) => {
            if (added !== undefined && !lifetimeSignal.aborted) refreshDigest()
          }, report))
          if (!isAgentInReadOnlyPlanMode(ctx, liveRoot)) {
            const turnId = resolvePreStepTurnId(msgId, turnAdoptionSignals.get(session.id)?.turn)
            void trackInFlight(store.v3.captureUserMessageProspective(
              userText, viewWs ? String(viewWs) : undefined, pickDefined({ turnId }),
            ).catch(report))
          }
        }
      }
    }
    const pending = pendingShadows.get(session.id)
    if (pending === undefined) return
    const visible = getVisibleSeqs(session)
    const committed = new Set([...pending].filter(seq => !visible.has(seq)))
    if (committed.size === 0) return
    for (const seq of committed) pending.delete(seq)
    if (pending.size === 0) pendingShadows.delete(session.id)
    void trackInFlight(store.recordShadowed(session.id, committed).catch(report))
  }

  const handleTurnEndEvent = (
    session: Parameters<Parameters<typeof ctx.on<'session/event'>>[1]>[0],
    event: Extract<SessionEvent, { type: 'turn/end' }>,
  ) => {
    const liveRoot = findLiveRoot(ctx, session.id)
    const turnSignal = turnAdoptionSignals.get(session.id)
    turnAdoptionSignals.delete(session.id)
    pendingToolCues.clearSession(session.id)
    if (liveRoot === undefined) {
      for (const [subAgent, proj] of subagentProjections.entries()) {
        if (subAgent.session.id === session.id) { trySettleSubagentProposals(proj.rootSessionId, subAgent); break }
      }
      return
    }
    const helpfulIds = turnHelpfulCandidates.get(session.id)
    turnHelpfulCandidates.delete(session.id)
    const candidateRecords = (helpfulIds === undefined ? [] : [...helpfulIds].slice(0, 8))
      .map(id => store.get(id)).filter((row): row is NonNullable<typeof row> => row !== undefined)
    const turnNum = event.data.turn
    const assistantParts = turnSignal?.turn === turnNum ? turnSignal.assistantParts : []
    const toolArgParts = turnSignal?.turn === turnNum ? turnSignal.toolArgParts : []
    const readOnly = isAgentInReadOnlyPlanMode(ctx, liveRoot)
    evaluateAndSettleTurnAdoptionFeedback({
      ctx, store, causalTracker, sessionId: session.id, turn: turnNum, reasonKind: event.data.reason.kind,
      userText: turnSignal?.turn === turnNum ? turnSignal.userText : '',
      assistantParts, toolArgParts, candidateRecords, readOnly, signal: lifetimeSignal, trackInFlight,
    })
    void trackInFlight(store.flushPendingMaintenance().catch(report))
    void trackInFlight(store.pruneRecent().catch(report))
    const pendingRecalled = pendingTurnRecalledIdsBySession.get(session.id)
    pendingTurnRecalledIdsBySession.delete(session.id)
    if (pendingRecalled !== undefined && pendingRecalled.length > 0) {
      touchLruMap(lastTurnRecalledIdsBySession, session.id, pendingRecalled, 256)
    }

    if (event.data.reason.kind === 'completed' && !readOnly && !taintedSessions.has(session.id)) {
      let recoveryView: ReturnType<typeof memoryView> | undefined
      try { recoveryView = memoryView(ctx, session.id) } catch (error) {
        ctx.logger.debug('avenlo-memory: post-turn memory view unavailable (%s): %s', session.id, error)
      }
      if (recoveryView !== undefined) {
        const guardErrorPrefix = 'memory: autonomous recovery staging aborted'
        const { combinedSignal, assertLive } = acquireSessionGuard(autonomousRecoveryAbortBySession, session.id, guardErrorPrefix)
        const turnEndSeq = event.seq, inheritedCount = liveRoot.session.inheritedEventCount, targetView = recoveryView
        const prevQueue = autonomousRecoveryQueueBySession.get(session.id) ?? Promise.resolve()
        const nextTask = trackInFlight(prevQueue.then(async () => {
          if (combinedSignal.aborted) return
          const observation = await observe(session.id, combinedSignal)
          try {
            const ownEvents = observation.events.filter(ev => ev.seq >= inheritedCount)
            const turnStart = ownEvents.find(ev => ev.type === 'turn/start' && ev.data.turn === turnNum && ev.seq < turnEndSeq)
            const currentTurnUserTexts: string[] = []
            const currentTurnUserSeqs: number[] = []
            if (turnStart !== undefined) {
              for (const ev of ownEvents) {
                if (ev.seq <= turnStart.seq || ev.seq >= turnEndSeq || ev.type !== 'user/message') continue
                const evKind: string = ev.data.source.kind, evMsgId = readMessageId(ev.data.id)
                let acceptedText: string | undefined
                if (evKind === 'user') {
                  acceptedText = joinNonCompanionText(ev.data.content)
                } else if (evKind === 'avenlo-pet' && evMsgId !== undefined) {
                  const pet = ctx.get('avenloPetPresence')
                  const verifiedPet = pet?.verifiedPetTextForMessage?.(session.id, evMsgId)?.trim()
                  if (verifiedPet !== undefined && verifiedPet.length > 0 && !verifiedPet.startsWith('[avenlo-companion:')) {
                    acceptedText = verifiedPet
                  } else if (pet?.isVerifiedPetMessage?.(session.id, evMsgId) === true) {
                    acceptedText = joinNonCompanionText(ev.data.content)
                  }
                } else if (evKind === 'avenlo-voice' && evMsgId !== undefined) {
                  const verifiedAsr = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(session.id, evMsgId)?.trim()
                  if (verifiedAsr !== undefined && verifiedAsr.length > 0) acceptedText = verifiedAsr
                }
                if (acceptedText !== undefined) {
                  currentTurnUserTexts.push(acceptedText)
                  currentTurnUserSeqs.push(Number(ev.seq))
                }
              }
            }
            const candidates = experienceCandidates(
              observation.events, inheritedCount, 20,
              (sid, msgId) => ctx.get('avenloPetPresence')?.isVerifiedPetMessage?.(sid, msgId) === true, session.id,
            ).filter(c => c.seqs[2] === turnEndSeq && c.recoveredFromTools !== undefined && c.recoveredFromTools.length > 0)
            for (const candidate of candidates) {
              const currentCount = autonomousRecoveryDraftsBySession.get(session.id) ?? 0
              if (currentCount >= MAX_SESSION_AUTONOMOUS_RECOVERY_DRAFTS) break
              const staged = await store.stageAutonomousRecoveryDraft(
                { candidate, userTexts: currentTurnUserTexts }, targetView, combinedSignal, assertLive,
              )
              if (staged === undefined) continue
              autonomousRecoveryDraftsBySession.set(session.id, currentCount + 1)
              if (!lifetimeSignal.aborted) refreshDigest()
            }
            const toolRecoveryTraces: PostTurnToolRecoveryTrace[] = candidates.map(c => ({
              failedTools: c.recoveredFromTools ?? [],
              recoveredTool: c.toolName,
              ...pickDefined({ failureSummary: c.failureSummary, stepSequence: c.stepSequence }),
              seqs: c.seqs,
            }))
            if (currentTurnUserTexts.length > 0 || toolRecoveryTraces.length > 0) {
              const extracted = await runPostTurnMemoryExtraction({
                ctx, agent: liveRoot, store, view: targetView, turn: turnNum,
                reasonKind: event.data.reason.kind, readOnly, tainted: taintedSessions.has(session.id),
                userTexts: currentTurnUserTexts, sourceSeqs: currentTurnUserSeqs, toolRecoveryTraces,
                signal: combinedSignal, assertLive,
              })
              const totalChanged = extracted.memoriesCommitted + extracted.conflictsResolved
                + extracted.pitfallsCommitted + extracted.draftsStaged
              if (totalChanged > 0 && !lifetimeSignal.aborted) refreshDigest()
            }
          } finally { observation[Symbol.dispose]() }
        }).catch((error: unknown) => {
          const msg = errorMessage(error)
          const skip = combinedSignal.aborted || msg.startsWith(guardErrorPrefix) || msg.includes('拒绝保存密钥')
            || msg.includes('用户要求取消或不要记') || msg.includes('来源记录不完整') || msg.includes('当前会话不可观察')
          if (!skip && !lifetimeSignal.aborted) report(error)
        }))
        autonomousRecoveryQueueBySession.set(session.id, nextTask.then(() => {}, (error: unknown) => {
          if (!combinedSignal.aborted) ctx.logger.debug('avenlo-memory: autonomous recovery queue settled with error: %s', error)
        }))
      }
    }
    scheduleVectorWarmup()
    scheduleModelIndexWarmup()
    if (pendingCompactionConsolidations.has(session.id)) {
      pendingCompactionConsolidations.set(session.id, { attempts: 0 })
      scheduleCompactionConsolidation(session.id)
    }
  }

  ctx.on('session/event', (session, event) => {
    if (lifetimeSignal.aborted) return
    if (ctx.get('sessionQuery') !== undefined) {
      if (liveObservedEvents.size > 0 || overflowedObservedSessions.size > 0) {
        liveObservedEvents.clear(); overflowedObservedSessions.clear()
      }
    } else if (!overflowedObservedSessions.has(session.id)) {
      const observed = liveObservedEvents.get(session.id)
      if (observed === undefined) liveObservedEvents.set(session.id, [event])
      else if (observed.length >= MAX_FALLBACK_OBSERVED_EVENTS) {
        overflowedObservedSessions.add(session.id); liveObservedEvents.delete(session.id)
      } else observed.push(event)
    }

    if (event.type === 'compaction/summary') {
      const pending = pendingShadows.get(session.id) ?? new Set<number>()
      for (const seq of event.data.shadowedSeqs) pending.add(seq)
      pendingShadows.set(session.id, pending)
      if (findLiveRoot(ctx, session.id) !== undefined) {
        void trackInFlight(store.noteCompactionCueSummary(session.id, event.data.shadowedSeqs).catch(report))
        pendingCompactionConsolidations.set(session.id, { attempts: 0 })
      }
    } else if (event.type === 'user/message') {
      handleUserMessageEvent(session, event)
    } else if (event.type === 'assistant/message') {
      const turnNum = event.data.turn
      let signal = turnAdoptionSignals.get(session.id)
      if (signal === undefined || signal.turn !== turnNum) {
        signal = { turn: turnNum, userText: '', assistantParts: [], toolArgParts: [] }
        turnAdoptionSignals.set(session.id, signal)
      }
      for (const blk of event.data.message.content) {
        if (blk.type === 'text' && blk.text.trim().length > 0) signal.assistantParts.push(blk.text)
        else if (blk.type === 'tool-call' && blk.arguments.length > 0 && !signal.toolArgParts.includes(blk.arguments)) {
          signal.toolArgParts.push(blk.arguments)
        }
      }
    } else if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
      causalTracker.observeSessionEvent(session.id, event)
      const callKey = event.type === 'tool/call' ? `${session.id}:${event.data.callId}` : `${session.id}:${event.data.subCallId}`
      if (MUTATING_WORKSPACE_TOOL_RE.test(event.data.name)) {
        if (event.type === 'tool/ptc-dispatch') {
          pendingMutatingToolCalls.delete(callKey); invalidateLivenessForSession(session.id)
        } else touchLruSet(pendingMutatingToolCalls, callKey, 512)
      } else if (event.type === 'tool/ptc-dispatch' && pendingMutatingToolCalls.delete(callKey)) {
        invalidateLivenessForSession(session.id)
      }
      if (event.type === 'tool/call' && event.data.arguments.length > 0) {
        let sig = turnAdoptionSignals.get(session.id)
        if (sig === undefined || sig.turn !== event.data.turn) {
          sig = { turn: event.data.turn, userText: '', assistantParts: [], toolArgParts: [] }
          turnAdoptionSignals.set(session.id, sig)
        }
        if (!sig.toolArgParts.includes(event.data.arguments)) sig.toolArgParts.push(event.data.arguments)
      }
      if (EXTERNAL_TAINT_TOOL_RE.test(event.data.name)) taintedSessions.add(session.id)
      const isOwnSeq = (seq: SessionSeq) => findLiveRoot(ctx, session.id)?.session.isOwnSeq(seq) === true
      const settledCue = pendingToolCues.observeToolEvent(session.id, event, isOwnSeq)
      if (settledCue !== undefined && !isSkydiveCueSession(session.id)) {
        void trackInFlight(store.recordToolCue(session.id, settledCue.seq, settledCue.name, settledCue.args).catch(report))
      }
    } else if (event.type === 'tool/result') {
      causalTracker.observeSessionEvent(session.id, event)
      if (pendingMutatingToolCalls.delete(`${session.id}:${event.data.message.toolCallId}`)) invalidateLivenessForSession(session.id)
      const isOwnSeq = (seq: SessionSeq) => findLiveRoot(ctx, session.id)?.session.isOwnSeq(seq) === true
      const settledCue = pendingToolCues.observeToolEvent(session.id, event, isOwnSeq)
      if (settledCue !== undefined && !isSkydiveCueSession(session.id)) {
        void trackInFlight(store.recordToolCue(session.id, settledCue.seq, settledCue.name, settledCue.args).catch(report))
      }
    } else if (event.type === 'turn/start') {
      causalTracker.observeSessionEvent(session.id, event)
      turnAdoptionSignals.set(session.id, { turn: event.data.turn, userText: '', assistantParts: [], toolArgParts: [] })
      if (findLiveRoot(ctx, session.id) !== undefined) {
        store.notifyTurnStart()
        preemptModelIndexWarmup()
      }
    } else if (event.type === 'turn/end') {
      handleTurnEndEvent(session, event)
    } else if (event.type === 'compaction/end') {
      pendingShadows.delete(session.id)
      if (pendingCompactionConsolidations.has(session.id)) scheduleCompactionConsolidation(session.id)
    }
  }, { global: true })

  await ctx.inject(['agents', 'tools'], (scope) => {
    const installed = new Map<Agent, () => void>()
    const disposeGuard = typeof scope.tools.guard === 'function'
      ? scope.tools.guard((exec) => {
        const proj = exec.agent === undefined ? undefined : subagentProjections.get(exec.agent)
        if (proj === undefined) return undefined
        if (proj.revokedByForget.size > 0 && !SUBAGENT_READ_ONLY_TOOLS.has(exec.name)) {
          return 'memory: 主会话已遗忘先前投影的记忆，请等待下一步失效通知同步后再执行写入或外部操作。'
        }
        if (proj.inheritedPrivacy
          && (EXTERNAL_TAINT_TOOL_RE.test(exec.name) || SHELL_EXEC_TOOL_RE.test(exec.name) || CODE_EXEC_EXFIL_TOOL_RE.test(exec.name))) {
          return 'memory: 继承父会话上下文的 fork 子代理禁止直接调用外部网络、外发、命令行或脚本执行工具，以防私人记忆泄露。'
        }
        return undefined
      })
      : () => {}

    const install = (agent: Agent) => {
      if (lifetimeSignal.aborted) return
      syncWorkspaceAnchors()
      if (installed.has(agent)) return
      if (isLiveNonSubagentRoot(scope.agents, agent)) {
        scheduleInitialWarmupOnce()
        const preset = agent.session.header.agentPreset ?? 'standard'
        const registerAllTools = preset === 'chat'
        const registerExperience = registerAllTools || preset === 'super-agent' || preset === 'standard' || isAvenloStudyPreset(preset)
        const disposeMemory = registerMemoryTools(agent, store, host, lifetimeSignal, observe, {
          toolFilter: registerAllTools ? 'all' : 'core',
          getRecallStrategy, readBailianKey,
          onSearchExecuted: ({ sessionId, hitCount, readOnly, domain, recordIds }) => {
            if (recordIds.length > 0) {
              const proj = rootCoreProjections.get(sessionId)
              if (proj !== undefined) for (const id of recordIds) proj.deliveredRecalledIds.add(id)
            }
            if (readOnly || hitCount <= 0) return
            recordSessionSearchHits(sessionId, recordIds)
            const missed = lastZeroHitPreRecall.get(sessionId)
            if (missed !== undefined && Date.now() - missed.at <= 120_000) {
              lastZeroHitPreRecall.delete(sessionId)
              store.recordRetrievalFeedback({ kind: 'miss_followup_search', ...pickDefined({ domain }), recordIds })
            } else addHelpfulCandidates(sessionId, recordIds)
          },
        })
        const disposeExperience = registerExperience
          ? registerExperienceTools(agent, store, host, lifetimeSignal, observe)
          : () => {}
        installed.set(agent, () => { disposeExperience(); disposeMemory() })
        return
      }
      const rootSessionId = resolveRootSessionId(scope.agents, agent)
      if (rootSessionId !== undefined) {
        const disposePropose = registerSubagentMemoryProposeTool(
          agent, rootSessionId, store, lifetimeSignal, taintedSessions, trustedRelayMsgIds,
        )
        const seededProjectedIds = new Set<MemoryId>()
        const inheritedPrivacy = seedForkSubagentPrivacy(
          ctx, store, rootSessionId, rootCoreProjections, agent.session.inheritedEventCount, seededProjectedIds,
        )
        subagentProjections.set(agent, {
          rootSessionId, snapshotInjected: false, projectedIds: seededProjectedIds,
          invalidatedIds: new Set(), revokedByForget: new Set(), inheritedPrivacy,
        })
        installed.set(agent, () => {
          disposePropose(); subagentProjections.delete(agent); trySettleSubagentProposals(rootSessionId)
        })
      }
    }
    for (const agent of scope.agents.list()) install(agent)
    scope.on('agent/created', ({ agent }) => { install(agent) })
    scope.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') return
      const proj = subagentProjections.get(agent)
      if (proj !== undefined) { trySettleSubagentProposals(proj.rootSessionId, agent); return }
      if (isLiveNonSubagentRoot(scope.agents, agent)) {
        void trackInFlight(store.flushPendingMaintenance().catch(report))
        store.notifyTurnIdle()
      }
    })
    scope.on('agent/disposed', ({ agent }) => { installed.get(agent)?.(); installed.delete(agent) })
    scope.effect(() => () => {
      disposeGuard()
      for (const dispose of installed.values()) dispose()
      installed.clear()
      subagentProjections.clear()
    })
  })

  return {
    abortSessionControllers: () => {
      for (const timer of compactionTimers.values()) clearTimeout(timer)
      compactionTimers.clear()
      pendingCompactionConsolidations.clear()
      for (const ctrl of autonomousRecoveryAbortBySession.values()) ctrl.abort(new Error('memory plugin disposed'))
      autonomousRecoveryAbortBySession.clear()
    },
    clearLifecycleState: () => {
      for (const c of sessionCollections) c.clear()
      causalTracker.clear()
      pendingMutatingToolCalls.clear()
      pendingToolCues.clear()
    },
  }
}

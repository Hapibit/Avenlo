/**
 * Owner-only QQ-to-Desktop Root Agent command bridge controller.
 *
 * Strictly isolates computer-task execution from lightweight companion chat (`turn-pipeline.ts`):
 * - Hard security gate: reachable ONLY for verified `owner_main` private DMs when `ownerAgentMode !== 'off'`,
 *   non-silent, and non-disposed. Group chats (`social_group:*`) and non-owner DMs (`social_dm:*`) are physically unreachable.
 * - Recursion & takeover guard: temporarily denies `avenlo_qq_send`, `avenlo_qq_list_contacts`, and
 *   irreversible desktop GUI takeover tools on the target agent during execution via
 *   `tools.guard({ recheckAtDispatch: true })` and strictly releases in `finally`.
 * - Clean output extraction: forwards ONLY the final `assistant/message` plain text containing no `tool-call` blocks,
 *   with a single slow-turn progress notice (`1_500ms`), timeout cancellation (`180_000ms`), and panic-silent/dispose abort.
 *
 * @module packages/avenlo/qq/src/qq-agent-bridge.ts
 */

import { randomUUID } from 'node:crypto'
import type { QqMemoryAdapter } from './memory-lens.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { QqChatService } from './qq-chat-service.ts'
import {
  CANCEL_COMMAND_RE,
  createBridgeTurnTracker,
  createBridgeUserMessage,
  DEFAULT_PROGRESS_NOTICE_MS,
  DEFAULT_SLOW_NOTICE_MS,
  DEFAULT_TASK_TIMEOUT_MS,
  EXPLICIT_TASK_RE,
  extractPureAssistantText,
  formatBridgeProgressNotice,
  formatBridgeTimeoutMessage,
  formatInboundQqDisplayText,
  formatPinnedSessionUnavailableMessage,
  formatStudyReviewAnswerPrompt,
  GUI_TAKEOVER_DENIED_TOOLS,
  hasOwnedMessageQueuedInInbox,
  installRecursionLock,
  isAgentInPlanMode,
  isClearComputerWorkIntent,
  isSessionEventLike,
  listEligibleDesktopRoots,
  OWNER_AGENT_MODE_OFF_HINT,
  OWNER_AGENT_USAGE_HINT,
  QQ_BRIDGE_DENIED_TOOLS,
  readFallbackAssistantReply,
  readSessionEvents,
  readTurnEndOutcome,
  resolveActivePendingStudyReview,
  splitReplyIntoQqChunks,
  STUDY_REVIEW_PENDING_TTL_MS,
  subscribeBridgeWaitNotices,
  summarizeTask,
  type EligibleDesktopRoot,
  type PendingStudyReviewState,
  type StructuralAgentUserMessage,
  type StructuralBridgeAgent,
  type StructuralBridgeAgentsRegistry,
  type StructuralBridgeAgentTools,
  type StructuralBridgeInbox,
  type StructuralBridgeSession,
  type StructuralSessionEvent,
} from './qq-agent-bridge-helpers.ts'
import {
  classifyLlmErrorKind,
  formatHonestLlmErrorDetail,
  getSanitizedLlmErrorHint,
} from './qq-llm-fallback.ts'
import {
  captureOwnerQqPromises,
  type OwnerQqPromiseInput,
} from './qq-promise-capture.ts'
import { isRecord } from './qq-shared-utils.ts'
import { expandAuthenticatedOwnerStudyBatch } from './study-micro-review.ts'
import {
  type DshHostContextLike,
  type InboundQqMessage,
  type LoggerLike,
  type QqAgentSessionOption,
  type QqOwnerAgentCancelReceipt,
  type QqOwnerAgentMode,
  type QqOwnerAgentTaskStatus,
  type QqTurnPrincipal,
  type QqUserId,
} from './types.ts'

export {
  extractPureAssistantText,
  GUI_TAKEOVER_DENIED_TOOLS,
  isClearComputerWorkIntent,
  QQ_BRIDGE_DENIED_TOOLS,
  splitReplyIntoQqChunks,
  type StructuralAgentUserMessage,
  type StructuralBridgeAgent,
  type StructuralBridgeAgentsRegistry,
  type StructuralBridgeAgentTools,
  type StructuralBridgeInbox,
  type StructuralBridgeSession,
  type StructuralSessionEvent,
}

/** Outcome returned by `QqOwnerAgentBridge.tryHandleOwnerBatch`. */
export type QqOwnerAgentBatchOutcome =
  | { readonly handled: false }
  | {
    readonly handled: true
    readonly action:
      | 'started'
      | 'steered'
      | 'steer_failed'
      | 'cancelled'
      | 'no_active_task'
      | 'usage_hint'
      | 'no_session'
      | 'busy_other_session'
      | 'mode_off'
      | 'duplicate'
    readonly taskId?: string | undefined
    readonly completion?: Promise<QqOwnerAgentTaskStatus> | undefined
  }

/** Dependencies injected into `createQqOwnerAgentBridge`. */
export interface QqOwnerAgentBridgeDeps {
  readonly ctx: DshHostContextLike
  readonly memory: QqMemoryAdapter
  readonly chat: QqChatService
  readonly getClient: () => QqOneBotClient | null
  readonly getMode: () => QqOwnerAgentMode
  readonly getPreferredSessionId: () => string | null
  readonly getBotQq: () => string
  readonly getSelfName: () => string
  readonly recordOwnerPromise?: ((input: OwnerQqPromiseInput) => void | Promise<unknown>) | undefined
  readonly isSilent: () => boolean
  readonly isDisposed: () => boolean
  readonly slowNoticeMs?: number | undefined
  readonly taskTimeoutMs?: number | undefined
  readonly nowMs?: (() => number) | undefined
  readonly log?: LoggerLike | undefined
}

/** Controller bridging verified owner QQ tasks to a live desktop root Agent. */
export interface QqOwnerAgentBridge {
  tryHandleOwnerBatch(
    batch: readonly InboundQqMessage[],
    principal: QqTurnPrincipal,
  ): Promise<QqOwnerAgentBatchOutcome>
  getTaskStatus(): QqOwnerAgentTaskStatus
  listAvailableSessions(): QqAgentSessionOption[]
  cancelOwnerAgentTask(): Promise<QqOwnerAgentCancelReceipt>
  handlePanicSilent(): void
  handleOwnerRebound(): void
  handleModeChanged(nextMode: QqOwnerAgentMode): void
  whenIdle(): Promise<void>
  dispose(): void
}

interface ActiveTaskRun {
  readonly taskId: string
  readonly sessionId: string
  readonly ownerQq: QqUserId
  readonly agent: StructuralBridgeAgent
  readonly startedAtMs: number
  summary: string
  slowNoticeSent: boolean
  settled: boolean
  readonly registerSteeredMessageId: (messageId: string) => void
  readonly unregisterSteeredMessageId: (messageId: string) => void
  readonly completion: Promise<QqOwnerAgentTaskStatus>
  readonly cancel: (options: {
    readonly status: 'cancelled' | 'timeout'
    readonly notifyQqText?: string | undefined
    readonly cancelAgent: boolean
  }) => Promise<QqOwnerAgentTaskStatus>
}

/**
 * Create the owner-only QQ-to-Desktop Agent bridge controller.
 * @param deps - Host context, memory/chat stores, OneBot client accessor, mode/session config, and lifecycle flags.
 * @returns `QqOwnerAgentBridge` controller instance.
 */
export function createQqOwnerAgentBridge(deps: QqOwnerAgentBridgeDeps): QqOwnerAgentBridge {
  const now = deps.nowMs ?? Date.now
  const slowNoticeMs = Math.max(10, Math.trunc(deps.slowNoticeMs ?? DEFAULT_SLOW_NOTICE_MS))
  const taskTimeoutMs = Math.max(50, Math.trunc(deps.taskTimeoutMs ?? DEFAULT_TASK_TIMEOUT_MS))

  let disposed = false
  let activeRun: ActiveTaskRun | null = null
  let lastStatus: QqOwnerAgentTaskStatus = { status: 'idle' }
  let pendingStudyReview: PendingStudyReviewState | null = null

  const clearPendingStudyReview = (sessionId?: string): void => {
    if (pendingStudyReview && (sessionId === undefined || pendingStudyReview.sessionId === sessionId)) {
      pendingStudyReview = null
    }
  }
  const isBridgeDisposed = (): boolean => disposed || deps.isDisposed()

  type TargetResolution =
    | { readonly kind: 'found'; readonly agent: StructuralBridgeAgent; readonly sessionId: string }
    | { readonly kind: 'none_open' }
    | { readonly kind: 'pinned_unavailable'; readonly preferredSessionId: string; readonly available: readonly EligibleDesktopRoot[] }

  const resolveTargetAgent = (): TargetResolution => {
    const eligible = listEligibleDesktopRoots(deps.ctx)
    if (eligible.length === 0) return { kind: 'none_open' }
    const preferred = deps.getPreferredSessionId()?.trim() || null
    if (preferred) {
      const exact = eligible.find(item => item.sessionId === preferred)
      if (exact) return { kind: 'found', agent: exact.agent, sessionId: exact.sessionId }
      return { kind: 'pinned_unavailable', preferredSessionId: preferred, available: eligible }
    }
    const first = eligible[0]
    return first ? { kind: 'found', agent: first.agent, sessionId: first.sessionId } : { kind: 'none_open' }
  }

  const canSendToOwner = (ownerQq: QqUserId): boolean => (
    !isBridgeDisposed()
    && !deps.isSilent()
    && deps.memory.getVerifiedOwnerQqId() === ownerQq
  )

  const sendOwnerReply = async (ownerQq: QqUserId, text: string): Promise<boolean> => {
    if (!canSendToOwner(ownerQq)) return false
    const client = deps.getClient()
    if (!client || client.status !== 'connected') return false
    const chunks = splitReplyIntoQqChunks(text)
    if (chunks.length === 0) return false
    const deliveredChunks: string[] = []
    for (const chunk of chunks) {
      if (!canSendToOwner(ownerQq)) break
      try {
        await client.sendPrivateMsg(ownerQq, [{ type: 'text', data: { text: chunk } }])
        deliveredChunks.push(chunk)
      } catch (err) {
        deps.log?.warn?.(`[avenlo-qq] owner agent reply send failed: ${err instanceof Error ? err.message : String(err)}`)
        break
      }
    }
    if (deliveredChunks.length > 0 && deps.memory.getVerifiedOwnerQqId() === ownerQq) {
      deps.chat.recordMessage({
        scopeKey: 'owner_main',
        direction: 'out',
        senderId: deps.getBotQq().trim() || 'avenlo',
        senderName: deps.getSelfName() || 'Avenlo',
        text: deliveredChunks.join('\n'),
        createdAt: now(),
      })
      return true
    }
    return false
  }

  const recordInboundOwnerBatch = (batch: readonly InboundQqMessage[], ownerQq: QqUserId): void => {
    if (deps.memory.getVerifiedOwnerQqId() !== ownerQq) return
    const ts = now()
    for (const msg of batch) {
      if (!msg.text.trim()) continue
      deps.chat.recordMessage({
        scopeKey: 'owner_main',
        direction: 'in',
        senderId: msg.senderId,
        senderName: msg.senderNickname,
        text: formatInboundQqDisplayText(msg),
        createdAt: msg.receivedAtMs || ts,
      })
    }
  }

  const subscribeTargetSession = (
    agent: StructuralBridgeAgent,
    sessionId: string,
    onEvent: (event: StructuralSessionEvent) => void,
    onDisposed: () => void,
    onInboxDiscarded: (messageId: string) => void,
  ): { readonly subscribed: boolean; readonly unsubscribe: () => void } => {
    const unsubs: Array<() => void> = []
    const seenSeqs = new Set<number>()
    const dedupedOnEvent = (event: StructuralSessionEvent): void => {
      if (typeof event.seq === 'number') {
        if (seenSeqs.has(event.seq)) return
        seenSeqs.add(event.seq)
      }
      onEvent(event)
    }

    if (typeof agent.session?.subscribe === 'function') {
      try {
        const off = agent.session.subscribe((ev) => {
          if (isSessionEventLike(ev)) dedupedOnEvent(ev)
        })
        if (typeof off === 'function') unsubs.push(off)
      } catch (err) {
        deps.log?.warn?.(`[avenlo-qq] session.subscribe warning: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const bindCordisListener = (
      emitter: { on?(event: string, listener: (...args: unknown[]) => void): () => void } | undefined,
      isAgentScoped: boolean,
    ): void => {
      if (!emitter || typeof emitter.on !== 'function') return
      const matchesAgent = (candidate: unknown): boolean => (
        candidate === agent || (isRecord(candidate) && candidate.id === sessionId)
      )
      const offSession = emitter.on('session/event', (sessionArg: unknown, eventArg: unknown) => {
        if (!isSessionEventLike(eventArg)) return
        const matched = sessionArg === agent.session
          || (isRecord(sessionArg) && typeof sessionArg.id === 'string' && sessionArg.id === sessionId)
        if (matched) dedupedOnEvent(eventArg)
      })
      if (typeof offSession === 'function') unsubs.push(offSession)
      const offAgentDisposed = emitter.on('agent/disposed', (payload: unknown) => {
        if (isRecord(payload) && matchesAgent(payload.agent)) onDisposed()
      })
      if (typeof offAgentDisposed === 'function') unsubs.push(offAgentDisposed)
      const offSessionDisposed = emitter.on('session/disposed', (sessionArg: unknown) => {
        if (sessionArg === agent.session || (isRecord(sessionArg) && sessionArg.id === sessionId)) onDisposed()
      })
      if (typeof offSessionDisposed === 'function') unsubs.push(offSessionDisposed)
      const offInboxDiscarded = emitter.on('agent/inbox/discarded', (payload: unknown) => {
        if (!isRecord(payload)) return
        if (payload.agent === undefined ? !isAgentScoped : !matchesAgent(payload.agent)) return
        const msg = payload.message
        const msgId = isRecord(msg) && typeof msg.id === 'string' ? msg.id.trim() : ''
        if (msgId) onInboxDiscarded(msgId)
      })
      if (typeof offInboxDiscarded === 'function') unsubs.push(offInboxDiscarded)
    }

    if (agent.ctx && typeof agent.ctx.on === 'function') bindCordisListener(agent.ctx, true)
    else if (typeof deps.ctx.on === 'function') bindCordisListener(deps.ctx, false)

    let cleaned = false
    return {
      subscribed: unsubs.length > 0,
      unsubscribe: () => {
        if (cleaned) return
        cleaned = true
        for (const off of unsubs) {
          try {
            off()
          } catch (err) {
            deps.log?.warn?.(`[avenlo-qq] session unsubscribe warning: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      },
    }
  }

  const startAgentTask = (params: {
    readonly agent: StructuralBridgeAgent
    readonly sessionId: string
    readonly ownerQq: QqUserId
    readonly taskBody: string
    readonly qqMessageId?: string | undefined
    readonly dispatchMode: 'followup' | 'steer'
    readonly isStudyReviewTurn?: boolean | undefined
  }): ActiveTaskRun => {
    const { agent, sessionId, ownerQq, taskBody, qqMessageId, dispatchMode, isStudyReviewTurn } = params
    const taskId = `qq-task-${randomUUID().slice(0, 8)}`
    const startedAtMs = now()
    const summary = summarizeTask(taskBody)
    const startSeq = typeof agent.session?.seq === 'number'
      ? agent.session.seq
      : (readSessionEvents(agent.session)?.length ?? 0)
    const userMsg = createBridgeUserMessage(taskBody, qqMessageId)
    const turnTracker = createBridgeTurnTracker({
      initialMessageId: userMsg.id,
      dispatchMode,
      startSeq,
      inspectInbox: ownedIds => hasOwnedMessageQueuedInInbox(agent, ownedIds, deps.log),
    })

    let lastPureAssistantText: string | null = null
    let observedSteps = 0
    let slowTimer: ReturnType<typeof setTimeout> | null = null
    let progressTimer: ReturnType<typeof setTimeout> | null = null
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let releaseLock: () => void = () => {}
    let unsubscribe: () => void = () => {}
    let unsubscribeWaitNotices: () => void = () => {}
    let resolveCompletion!: (status: QqOwnerAgentTaskStatus) => void
    const completion = new Promise<QqOwnerAgentTaskStatus>((resolve) => {
      resolveCompletion = resolve
    })

    const updateStatus = (next: QqOwnerAgentTaskStatus): QqOwnerAgentTaskStatus => {
      lastStatus = next
      return next
    }

    const cleanupResources = (): void => {
      if (slowTimer !== null) { clearTimeout(slowTimer); slowTimer = null }
      if (progressTimer !== null) { clearTimeout(progressTimer); progressTimer = null }
      if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null }
      unsubscribeWaitNotices()
      unsubscribe()
      releaseLock()
      if (activeRun === run) activeRun = null
    }

    const finalize = async (paramsOut: {
      readonly status: 'completed' | 'failed' | 'cancelled' | 'timeout'
      readonly notifyQqText?: string | undefined
      readonly cancelAgent?: boolean | undefined
    }): Promise<QqOwnerAgentTaskStatus> => {
      if (run.settled) return run.completion
      run.settled = true
      try {
        if (paramsOut.cancelAgent) {
          try {
            agent.cancel({ kind: 'user' })
          } catch (err) {
            deps.log?.warn?.(`[avenlo-qq] agent.cancel warning: ${err instanceof Error ? err.message : String(err)}`)
          }
        }
      } finally {
        cleanupResources()
      }

      const finalSnapshot = updateStatus({
        status: paramsOut.status, taskId, sessionId, summary: run.summary, startedAtMs, updatedAtMs: now(),
      })
      if (isStudyReviewTurn) {
        if (paramsOut.status === 'completed' && canSendToOwner(ownerQq)) {
          pendingStudyReview = { ownerQq, sessionId, expiresAtMs: now() + STUDY_REVIEW_PENDING_TTL_MS }
        } else {
          clearPendingStudyReview(sessionId)
        }
      }
      if (paramsOut.notifyQqText) await sendOwnerReply(ownerQq, paramsOut.notifyQqText)
      resolveCompletion(finalSnapshot)
      return finalSnapshot
    }

    const run: ActiveTaskRun = {
      taskId,
      sessionId,
      ownerQq,
      agent,
      startedAtMs,
      summary,
      slowNoticeSent: dispatchMode === 'steer',
      settled: false,
      registerSteeredMessageId: (messageId: string) => {
        turnTracker.addOwnedMessageId(messageId)
      },
      unregisterSteeredMessageId: (messageId: string) => {
        turnTracker.removeOwnedMessageId(messageId)
      },
      completion,
      cancel: ({ status, notifyQqText, cancelAgent }) => finalize({ status, notifyQqText, cancelAgent }),
    }

    activeRun = run
    if (isStudyReviewTurn) pendingStudyReview = { ownerQq, sessionId, expiresAtMs: startedAtMs + STUDY_REVIEW_PENDING_TTL_MS }
    updateStatus({ status: 'running', taskId, sessionId, summary, startedAtMs, updatedAtMs: startedAtMs })

    const handleSettledTurnEnd = (event: StructuralSessionEvent): void => {
      if (run.settled) return
      const outcome = readTurnEndOutcome(event)
      if (outcome.kind === 'aborted') {
        void finalize({ status: 'cancelled' }).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] aborted turn finalize warning: ${err instanceof Error ? err.message : String(err)}`)
        })
        return
      }
      if (outcome.kind === 'error') {
        const rawDetail = outcome.errorMessage ? formatHonestLlmErrorDetail(outcome.errorMessage, 240) : 'unspecified error'
        deps.log?.warn?.(`[avenlo-qq] desktop agent turn failed: ${rawDetail}`)
        const kind = outcome.errorMessage ? classifyLlmErrorKind(outcome.errorMessage) : 'unknown'
        const hint = kind === 'unknown' ? '执行时发生内部错误' : getSanitizedLlmErrorHint(kind)
        void finalize({
          status: 'failed',
          notifyQqText: `电脑端任务执行出错了（${hint}），你可以在电脑端会话里查看详情。`,
        }).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] failed turn finalize warning: ${err instanceof Error ? err.message : String(err)}`)
        })
        return
      }
      const reply = lastPureAssistantText
        ?? (turnTracker.canReadFallback()
          ? readFallbackAssistantReply(agent, turnTracker.getReplyFloorSeq(), deps.log)
          : null)
      const notifyQqText = reply || '电脑这边的任务已执行完毕，但没有产出可展示的文字回复。'
      void finalize({
        status: 'completed',
        notifyQqText,
      }).then(undefined, (err: unknown) => {
        deps.log?.warn?.(`[avenlo-qq] completed turn finalize warning: ${err instanceof Error ? err.message : String(err)}`)
      })
    }

    releaseLock = installRecursionLock(agent, deps.log)
    unsubscribeWaitNotices = subscribeBridgeWaitNotices({
      ctx: deps.ctx,
      agent,
      sessionId,
      onWaitNotice: (message) => {
        if (run.settled) return
        void sendOwnerReply(ownerQq, message).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] approval/question notice send warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      },
      log: deps.log,
    })
    const sub = subscribeTargetSession(
      agent,
      sessionId,
      (event) => {
        if (run.settled) return
        if (event.type === 'step/start') observedSteps += 1
        const step = turnTracker.observe(event)
        if (step.action === 'assistant_text') {
          lastPureAssistantText = step.text
        } else if (step.action === 'settle_turn') {
          handleSettledTurnEnd(step.event)
        } else if (step.clearReply) {
          lastPureAssistantText = null
        }
      },
      () => {
        if (run.settled) return
        clearPendingStudyReview(sessionId)
        void finalize({
          status: 'failed',
          notifyQqText: '目标桌面会话已关闭，本次电脑任务未能继续完成。',
        }).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] disposed session finalize warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      },
      (messageId) => {
        if (run.settled) return
        if (turnTracker.observeInboxDiscarded(messageId).action === 'all_discarded') {
          void finalize({ status: 'cancelled' }).then(undefined, (err: unknown) => {
            deps.log?.warn?.(`[avenlo-qq] discarded inbox finalize warning: ${err instanceof Error ? err.message : String(err)}`)
          })
        }
      },
    )
    unsubscribe = sub.unsubscribe

    if (!run.slowNoticeSent) {
      slowTimer = setTimeout(() => {
        slowTimer = null
        if (run.settled || run.slowNoticeSent) return
        run.slowNoticeSent = true
        void sendOwnerReply(ownerQq, '收到，我这就让电脑这边开始处理，做完跟你说一声。').then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] slow notice send warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, slowNoticeMs)
      slowTimer.unref()
    }

    if (taskTimeoutMs > DEFAULT_PROGRESS_NOTICE_MS + 15_000) {
      progressTimer = setTimeout(() => {
        progressTimer = null
        if (run.settled) return
        void sendOwnerReply(ownerQq, formatBridgeProgressNotice(observedSteps)).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] progress notice send warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, DEFAULT_PROGRESS_NOTICE_MS)
      progressTimer.unref()
    }
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null
      if (run.settled) return
      void finalize({
        status: 'timeout',
        cancelAgent: true,
        notifyQqText: formatBridgeTimeoutMessage(taskTimeoutMs),
      }).then(undefined, (err: unknown) => {
        deps.log?.warn?.(`[avenlo-qq] timeout finalize warning: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, taskTimeoutMs)
    timeoutTimer.unref()

    try {
      if (dispatchMode === 'steer' && typeof agent.steer === 'function') {
        agent.steer(userMsg)
      } else {
        agent.followup(userMsg)
      }
    } catch (err) {
      const rawDetail = formatHonestLlmErrorDetail(err, 240)
      deps.log?.warn?.(`[avenlo-qq] agent dispatch failed: ${rawDetail}`)
      const kind = classifyLlmErrorKind(err)
      const hint = kind === 'unknown' ? '会话调度失败，请稍后重试' : getSanitizedLlmErrorHint(kind)
      void finalize({
        status: 'failed',
        notifyQqText: `未能把任务交给电脑会话（${hint}），你可以在电脑端会话里查看详情。`,
      }).then(undefined, (finErr: unknown) => {
        deps.log?.warn?.(`[avenlo-qq] dispatch error finalize warning: ${finErr instanceof Error ? finErr.message : String(finErr)}`)
      })
      return run
    }

    if (!sub.subscribed && typeof agent.whenIdle === 'function') {
      void agent.whenIdle().then(
        () => {
          if (run.settled) return
          const reply = lastPureAssistantText
            ?? (turnTracker.canReadFallback()
              ? readFallbackAssistantReply(agent, turnTracker.getReplyFloorSeq(), deps.log)
              : null)
          const notifyQqText = reply || '电脑这边的任务已执行完毕，但没有产出可展示的文字回复。'
          return finalize({ status: 'completed', notifyQqText })
        },
        (err: unknown) => {
          if (run.settled) return
          const rawDetail = formatHonestLlmErrorDetail(err, 240)
          deps.log?.warn?.(`[avenlo-qq] agent whenIdle failed: ${rawDetail}`)
          const kind = classifyLlmErrorKind(err)
          const hint = kind === 'unknown' ? '执行时发生内部错误' : getSanitizedLlmErrorHint(kind)
          return finalize({
            status: 'failed',
            notifyQqText: `电脑端任务执行出错了（${hint}），你可以在电脑端会话里查看详情。`,
          })
        },
      ).then(undefined, (err: unknown) => {
        deps.log?.warn?.(`[avenlo-qq] whenIdle finalize warning: ${err instanceof Error ? err.message : String(err)}`)
      })
    }

    return run
  }

  return {
    async tryHandleOwnerBatch(batch, principal): Promise<QqOwnerAgentBatchOutcome> {
      const mode = deps.getMode()
      if (isBridgeDisposed() || deps.isSilent()) {
        return { handled: false }
      }
      const verifiedOwnerQq = deps.memory.getVerifiedOwnerQqId()
      if (
        !verifiedOwnerQq
        || principal.scopeKey !== 'owner_main'
        || principal.surface !== 'qq_dm'
        || principal.lens !== 'owner_main'
        || principal.batchTrust !== 'owner_trusted'
        || principal.isVerifiedOwner !== true
        || principal.containsNonOwner
        || principal.primarySenderId !== verifiedOwnerQq
        || batch.length === 0
        || !batch.every(m => m.surface === 'qq_dm' && m.senderId === verifiedOwnerQq)
      ) {
        return { handled: false }
      }

      const rawText = batch.map(m => m.text.trim()).filter(Boolean).join('\n').trim()
      if (!rawText) return { handled: false }

      const isCancelCommand = CANCEL_COMMAND_RE.test(rawText)
      const explicitMatch = !isCancelCommand ? EXPLICIT_TASK_RE.exec(rawText) : null
      const studyCommand = !isCancelCommand && !explicitMatch
        ? expandAuthenticatedOwnerStudyBatch({ batch, principal, verifiedOwnerQqId: verifiedOwnerQq })
        : null
      const activePendingStudy = resolveActivePendingStudyReview(pendingStudyReview, verifiedOwnerQq, now())
      if (pendingStudyReview && !activePendingStudy) pendingStudyReview = null
      const studyAnswerTarget = !isCancelCommand && !explicitMatch && !studyCommand && activePendingStudy
        ? listEligibleDesktopRoots(deps.ctx).find(item => item.sessionId === activePendingStudy.sessionId)
        : undefined
      if (!isCancelCommand && !explicitMatch && !studyCommand && activePendingStudy && !studyAnswerTarget) {
        pendingStudyReview = null
      }

      if (mode === 'off' && !studyCommand && !studyAnswerTarget && !(isCancelCommand && (activeRun || pendingStudyReview))) {
        if (!explicitMatch) return { handled: false }
        const offIds = batch.map(m => m.messageId.trim()).filter(Boolean)
        if (offIds.length > 0 && deps.memory.claimInboundMessageIds('owner_main', offIds, now()).length === 0) {
          return { handled: true, action: 'duplicate' }
        }
        recordInboundOwnerBatch(batch, verifiedOwnerQq)
        await sendOwnerReply(verifiedOwnerQq, OWNER_AGENT_MODE_OFF_HINT)
        return { handled: true, action: 'mode_off' }
      }

      const autoMatched = !isCancelCommand && !explicitMatch && !studyCommand && !studyAnswerTarget
        && mode === 'auto' && isClearComputerWorkIntent(rawText)
      if (!isCancelCommand && !explicitMatch && !studyCommand && !studyAnswerTarget && !autoMatched) return { handled: false }
      if (studyCommand && resolveTargetAgent().kind !== 'found') return { handled: false }

      const messageIds = batch.map(m => m.messageId.trim()).filter(Boolean)
      if (messageIds.length > 0 && deps.memory.claimInboundMessageIds('owner_main', messageIds, now()).length === 0) {
        return { handled: true, action: 'duplicate' }
      }

      recordInboundOwnerBatch(batch, verifiedOwnerQq)
      if (!isCancelCommand) {
        captureOwnerQqPromises({
          batch,
          principal,
          isOwnerRevoked: () => deps.memory.getVerifiedOwnerQqId() !== verifiedOwnerQq,
          recordOwnerPromise: deps.recordOwnerPromise,
          nowMs: now(),
          log: deps.log,
        })
      }

      if (isCancelCommand) {
        clearPendingStudyReview()
        if (activeRun && !activeRun.settled) {
          const completion = activeRun.cancel({ status: 'cancelled', cancelAgent: true, notifyQqText: '已取消正在执行的电脑任务。' })
          await completion
          return { handled: true, action: 'cancelled', completion }
        }
        await sendOwnerReply(verifiedOwnerQq, '当前没有正在执行的电脑任务。')
        return { handled: true, action: 'no_active_task' }
      }

      let taskBody = rawText
      if (explicitMatch) taskBody = (explicitMatch[1] ?? '').trim()
      else if (studyCommand) taskBody = studyCommand.prompt
      else if (studyAnswerTarget) taskBody = formatStudyReviewAnswerPrompt(rawText)
      if (!taskBody) {
        await sendOwnerReply(verifiedOwnerQq, OWNER_AGENT_USAGE_HINT)
        return { handled: true, action: 'usage_hint' }
      }

      const target: TargetResolution = studyAnswerTarget
        ? { kind: 'found', agent: studyAnswerTarget.agent, sessionId: studyAnswerTarget.sessionId }
        : resolveTargetAgent()
      if (target.kind === 'none_open') {
        lastStatus = { status: 'failed', summary: summarizeTask(taskBody), updatedAtMs: now() }
        await sendOwnerReply(verifiedOwnerQq, '电脑端当前没有打开的桌面会话，请先在电脑端新建或打开一个对话后再试。')
        return { handled: true, action: 'no_session' }
      }
      if (target.kind === 'pinned_unavailable') {
        lastStatus = { status: 'failed', summary: summarizeTask(taskBody), updatedAtMs: now() }
        await sendOwnerReply(verifiedOwnerQq, formatPinnedSessionUnavailableMessage(target.preferredSessionId, target.available))
        return { handled: true, action: 'no_session' }
      }

      if (isAgentInPlanMode(deps.ctx, target.agent, deps.log)) {
        await sendOwnerReply(
          verifiedOwnerQq,
          '提示：当前桌面会话处于只读计划模式（Plan Mode），本次任务只会规划方案，不会实际修改文件。',
        )
      }

      const primaryQqMessageId = messageIds[0]

      if (activeRun && !activeRun.settled) {
        const currentRun = activeRun
        if (currentRun.agent === target.agent && typeof target.agent.steer === 'function') {
          const steerMsg = createBridgeUserMessage(taskBody, primaryQqMessageId)
          currentRun.registerSteeredMessageId(steerMsg.id)
          try {
            target.agent.steer(steerMsg)
          } catch (err) {
            currentRun.unregisterSteeredMessageId(steerMsg.id)
            const detail = formatHonestLlmErrorDetail(err, 240)
            deps.log?.warn?.(`[avenlo-qq] agent.steer failed: ${detail}`)
            const kind = classifyLlmErrorKind(err)
            const hint = kind === 'unknown' ? '会话暂时无法接收补充指令' : getSanitizedLlmErrorHint(kind)
            await sendOwnerReply(verifiedOwnerQq, `未能把补充要求插进当前任务（${hint}），原任务仍在继续执行。`)
            return {
              handled: true,
              action: 'steer_failed',
              taskId: currentRun.taskId,
              completion: currentRun.completion,
            }
          }
          if (studyAnswerTarget) clearPendingStudyReview()
          else if (studyCommand) {
            pendingStudyReview = { ownerQq: verifiedOwnerQq, sessionId: target.sessionId, expiresAtMs: now() + STUDY_REVIEW_PENDING_TTL_MS }
          }
          currentRun.summary = summarizeTask(taskBody)
          currentRun.slowNoticeSent = true
          if (!currentRun.settled) {
            lastStatus = {
              status: 'running',
              taskId: currentRun.taskId,
              sessionId: currentRun.sessionId,
              summary: currentRun.summary,
              startedAtMs: currentRun.startedAtMs,
              updatedAtMs: now(),
            }
            await sendOwnerReply(verifiedOwnerQq, '电脑这边正在处理上一条，已把你的补充要求插进当前任务。')
          }
          return {
            handled: true,
            action: 'steered',
            taskId: currentRun.taskId,
            completion: currentRun.completion,
          }
        }
        await sendOwnerReply(verifiedOwnerQq, '电脑端上一条任务还在执行中，请先等它完成或发送 /cancel 取消后再派新任务。')
        return { handled: true, action: 'busy_other_session', taskId: currentRun.taskId }
      }

      const isAgentBusy = target.agent.status === 'running'
      const dispatchMode: 'followup' | 'steer' = isAgentBusy && typeof target.agent.steer === 'function'
        ? 'steer'
        : 'followup'

      if (studyAnswerTarget) clearPendingStudyReview()
      const run = startAgentTask({
        agent: target.agent,
        sessionId: target.sessionId,
        ownerQq: verifiedOwnerQq,
        taskBody,
        qqMessageId: primaryQqMessageId,
        dispatchMode,
        isStudyReviewTurn: Boolean(studyCommand),
      })

      if (dispatchMode === 'steer' && !run.settled) {
        await sendOwnerReply(verifiedOwnerQq, '电脑这边正在处理上一条，已把你的补充要求插进当前任务。')
      }

      const dispatchedAction = dispatchMode === 'steer'
        ? (run.settled && lastStatus.status === 'failed' ? 'steer_failed' : 'steered')
        : 'started'
      return {
        handled: true,
        action: dispatchedAction,
        taskId: run.taskId,
        completion: run.completion,
      }
    },

    getTaskStatus(): QqOwnerAgentTaskStatus {
      return { ...lastStatus }
    },

    listAvailableSessions(): QqAgentSessionOption[] {
      return listEligibleDesktopRoots(deps.ctx).map(item => ({ id: item.sessionId, label: item.label }))
    },

    async cancelOwnerAgentTask(): Promise<QqOwnerAgentCancelReceipt> {
      clearPendingStudyReview()
      if (!activeRun || activeRun.settled) {
        return {
          cancelled: false,
          reason: 'idle',
          task: { ...lastStatus },
        }
      }
      const task = await activeRun.cancel({
        status: 'cancelled',
        cancelAgent: true,
        notifyQqText: '电脑端已取消正在执行的任务。',
      })
      return {
        cancelled: true,
        reason: 'cancelled',
        task,
      }
    },

    handlePanicSilent(): void {
      clearPendingStudyReview()
      if (activeRun && !activeRun.settled) {
        void activeRun.cancel({ status: 'cancelled', cancelAgent: true }).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] panic silent cancel warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    },

    handleOwnerRebound(): void {
      clearPendingStudyReview()
      if (activeRun && !activeRun.settled) {
        void activeRun.cancel({ status: 'cancelled', cancelAgent: true }).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] owner rebound cancel warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    },

    handleModeChanged(nextMode: QqOwnerAgentMode): void {
      if (nextMode === 'off' && activeRun && !activeRun.settled) {
        void activeRun.cancel({ status: 'cancelled', cancelAgent: true }).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] mode-off cancel warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    },

    async whenIdle(): Promise<void> {
      if (activeRun && !activeRun.settled) {
        await activeRun.completion
      }
    },

    dispose(): void {
      disposed = true
      clearPendingStudyReview()
      if (activeRun && !activeRun.settled) {
        void activeRun.cancel({ status: 'cancelled', cancelAgent: true }).then(undefined, (err: unknown) => {
          deps.log?.warn?.(`[avenlo-qq] dispose cancel warning: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
    },
  }
}

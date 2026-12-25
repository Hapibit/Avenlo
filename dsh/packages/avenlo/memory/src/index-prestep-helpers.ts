/** `agent/pre-step` 与 `user/message` 共享的回合身份、工作区可读名、表面检测与非阻塞复用晋升调度辅助。 */

import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { createBM25Index } from './bm25.ts'
import { needsSensitiveConfirmation } from './evolution.ts'
import { isAbortError, pickDefined, touchLruMap } from './internal-helpers.ts'
import type { RetrievalFeedbackKind } from './retrieval-harness.ts'
import type { MemoryStore } from './store.ts'
import { isLiveNonSubagentRoot } from './subagent-bridge.ts'
import type { MemoryDomain, MemoryId, MemoryPetDigestOptions, MemoryRecord, MemoryView, SessionMemoryLens } from './types.ts'
import { memoryView } from './workspace.ts'

const TRIVIAL_PRE_RECALL_QUERIES = new Set([
  '继续', '继续吧', '好的', '好', '嗯', '嗯嗯', '行', '是的', '对', '收到', '谢谢', '可以',
  'ok', 'okay', 'yes', 'yep', 'sure', 'continue', 'go on', 'thanks', 'thx', 'nice', 'cool',
])

/** 判断用户输入是否为无需触发跨轮检索与前瞻富化的极短应答/连接词。 */
export function isTrivialPreRecallQuery(text: string): boolean {
  const normalized = text.trim().replaceAll(/[。，,！!？?.…~～\s]+$/gu, '').toLowerCase()
  return normalized.length < 2 || TRIVIAL_PRE_RECALL_QUERIES.has(normalized)
}

/** 统一判定 `agent/pre-step` 是否应执行历史记忆预召回与 V3 富化检索（无痕模式、空文本或极短应答一律短路）。 */
export function shouldRunPreStepRecall(lens: SessionMemoryLens, text: string): boolean {
  return lens !== 'incognito' && text.length > 0 && !isTrivialPreRecallQuery(text)
}

/** 将 `getPetDigest` 可选参数归一化为稳定缓存键 `(maxItems:windowDays)`，与 `buildPetDigestSnapshot` 边界严格一致。 */
export function normalizePetDigestCacheKey(options?: MemoryPetDigestOptions): string {
  const rawMax = options?.maxItems
  const maxItems = rawMax !== undefined && Number.isFinite(rawMax) ? Math.min(12, Math.max(1, Math.trunc(rawMax))) : 3
  const rawWindow = options?.windowDays
  const windowDays = rawWindow !== undefined && Number.isFinite(rawWindow) ? Math.min(30, Math.max(1, Math.trunc(rawWindow))) : 7
  return `${String(maxItems)}:${String(windowDays)}`
}

interface OptionalPlanModeService { isRestricted?(agent: Agent): boolean }
interface OptionalAgentPresetsLookup { serviceFor?(agent: Agent, name: 'planMode'): OptionalPlanModeService | undefined }

/** 判断当前 Agent 是否处于只读 Plan 模式，避免在只读步触发写入或副作用。 */
export function isAgentInReadOnlyPlanMode(ctx: Context, agent: Agent): boolean {
  const getSvc = (obj: { get(n: string): unknown }) => obj.get('agentPresets') as OptionalAgentPresetsLookup | undefined
  const presets = getSvc(agent.ctx) ?? getSvc(ctx)
  const plan = (typeof presets?.serviceFor === 'function' ? presets.serviceFor(agent, 'planMode') : undefined)
    ?? (agent.ctx.get('planMode') as OptionalPlanModeService | undefined)
    ?? (ctx.get('planMode') as OptionalPlanModeService | undefined)
  return typeof plan?.isRestricted === 'function' ? plan.isRestricted(agent) : false
}

/** 检测会话可见面上是否已出现过历史 recall 或记忆工具查询结果，用于避免重复全量注入。 */
export function hasPriorHistoryRecallOnSurface(session: Agent['session'], pluginName: string): boolean {
  return session.deriveSurfaceMessages().some((entry) => {
    const kind: string = entry.message.source.kind
    return (kind === pluginName && entry.message.content.some(b => b.type === 'text' && b.text.includes('<recalled_memory>')))
      || (entry.message.role === 'tool' && entry.message.content.some(b => b.type === 'text' && b.text.includes('"records":')))
  })
}

/** 检测会话最新 `runtime-context` 消息是否已携带指定稳定 `<core_memory>` 文本。 */
export function hasCommittedCoreOnSurface(session: Agent['session'], coreText: string): boolean {
  if (coreText.length === 0) return true
  const surfaceMessages = session.deriveSurfaceMessages()
  for (let idx = surfaceMessages.length - 1; idx >= 0; idx -= 1) {
    const entry = surfaceMessages[idx]
    if (entry === undefined) continue
    const entrySourceKind: string = entry.message.source.kind
    if (entrySourceKind !== 'runtime-context') continue
    return entry.message.content.some(b => b.type === 'text' && b.text.includes(coreText))
  }
  return false
}

/** 从最新消息 ID 或当前回合号派生稳定 `turnId`，用于前瞻触发器同轮去重。 */
export function resolvePreStepTurnId(latestUserMsgId: string | undefined, activeTurn: number | undefined): string | undefined {
  if (latestUserMsgId !== undefined && latestUserMsgId.length > 0) return `msg:${latestUserMsgId}`
  if (activeTurn !== undefined) return `turn:${activeTurn}`
  return undefined
}

/** 解析当前视图所属工作区的可读名称，供 `workspace_enter` 按名称/目录名匹配。 */
export function resolvePreStepWorkspaceName(store: MemoryStore, view: MemoryView): string | undefined {
  if (view.workspaceId === undefined) return undefined
  const wsRoot = store.resolveWorkspaceRoot(view.workspaceId)
  if (wsRoot === undefined) return undefined
  const name = basename(wsRoot).trim()
  return name.length > 0 ? name : undefined
}

/** 在非只读 `pre-step` 成功注入记忆后异步累加复用计数并触发短期→长期晋升（零阻塞，不留空 catch）。 */
export function schedulePreStepUsagePromotion(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly ids: readonly MemoryId[]
  readonly view: MemoryView
  readonly signal: AbortSignal
  readonly readOnly: boolean
  readonly skipShortTermPromotion?: boolean
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
}): void {
  const { ctx, store, ids, view, signal, readOnly, skipShortTermPromotion, trackInFlight } = params
  if (readOnly || ids.length === 0 || signal.aborted) return
  const usageOptions = skipShortTermPromotion === true ? { skipShortTermPromotion: true } : undefined
  void trackInFlight(
    store.recordMatchedUsage(ids, view, signal, usageOptions).catch((error: unknown) => {
      if (signal.aborted || isAbortError(error)) return
      ctx.logger.debug('avenlo-memory: pre-step usage promotion skipped: %s', error)
    }),
  )
}

/** 仅在已送达 `<core_memory>` 的小集合内做 BM25 匹配，避免 `pre-step` 在已跑过混合召回后重复全库 `store.search`。 */
export function matchDeliveredCoreRecords(
  store: MemoryStore,
  deliveredIds: ReadonlySet<MemoryId>,
  view: MemoryView,
  query: string,
  limit = 4,
): MemoryRecord[] {
  if (deliveredIds.size === 0 || query.trim().length < 2) return []
  const delivered: MemoryRecord[] = []
  for (const id of deliveredIds) {
    const rec = store.get(id, view)
    if (rec !== undefined) delivered.push(rec)
  }
  if (delivered.length === 0) return []
  const bm25 = createBM25Index(delivered.map(record => ({ record, content: record.text })))
  return bm25(query).slice(0, limit).map(entry => entry.record)
}

/** 在 `turn/end` 记录检索反馈，并在正向反馈（`hit_helpful` / `causal_verified_pass`）达到复用阈值时触发短期→长期晋升。 */
export function settleTurnEndFeedbackAndPromotion(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly kind: RetrievalFeedbackKind
  readonly ids: readonly MemoryId[]
  readonly domain?: MemoryDomain | undefined
  readonly readOnly: boolean
  readonly allowShortTermPromotion?: boolean | undefined
  readonly signal: AbortSignal
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
}): void {
  const { ctx, store, kind, ids, domain, readOnly, allowShortTermPromotion = true, signal, trackInFlight } = params
  if (ids.length === 0) return
  const cappedIds = ids.slice(0, 5)
  store.recordRetrievalFeedback({ kind, ...pickDefined({ domain }), recordIds: cappedIds }, { readOnly })
  if (!readOnly && allowShortTermPromotion && !signal.aborted && (kind === 'hit_helpful' || kind === 'causal_verified_pass')) {
    void trackInFlight(
      store.promoteShortTermOnFeedback(cappedIds, signal).catch((error: unknown) => {
        if (signal.aborted || isAbortError(error)) return
        ctx.logger.debug('avenlo-memory: turn/end short-term promotion skipped: %s', error)
      }),
    )
  }
}

const COLLABORATION_CUE_TOOL_RE = /^avenlo_(?:graph|explain|practice)_/u
const MAX_PENDING_TOOL_CUES = 512

/** 待结果确认的协作工具调用暂存记录，防止失败工具调用被提前记为共同经历线索。 */
export interface PendingToolCueEntry {
  /** 对应 `tool/call` 或 `tool/ptc-dispatch-start` 事件的会话序号。 */
  readonly seq: SessionSeq
  /** 协作工具名称。 */
  readonly name: string
  /** 原始工具调用参数。 */
  readonly args: unknown
}

/** 有界暂存尚未返回结果的协作工具调用，仅在执行成功时释放给 `store.recordToolCue`。 */
export class PendingToolCueTracker {
  private readonly pending = new Map<string, PendingToolCueEntry>()

  /**
   * 暂存一条尚未结算的协作工具调用（非协作工具直接忽略，超上限按 LRU 淘汰）。
   * @param sessionId - 所属根会话标识。
   * @param callId - 工具调用标识（`callId` 或 `subCallId`）。
   * @param seq - 工具发起事件序号。
   * @param name - 工具名称。
   * @param args - 原始工具参数。
   */
  stage(sessionId: string, callId: string, seq: SessionSeq, name: string, args: unknown): void {
    if (!COLLABORATION_CUE_TOOL_RE.test(name)) return
    touchLruMap(this.pending, `${sessionId}:${callId}`, { seq, name, args }, MAX_PENDING_TOOL_CUES)
  }

  /**
   * 在 `tool/result` 到达时消费暂存项；仅当工具执行成功时返回待记线索，失败时丢弃返回 `undefined`。
   * @param sessionId - 所属根会话标识。
   * @param callId - 已完成工具调用标识。
   * @param succeeded - 工具是否成功返回（无错误标志）。
   * @returns 成功且命中暂存的协作工具调用记录，否则返回 `undefined`。
   */
  takeOnResult(sessionId: string, callId: string, succeeded: boolean): PendingToolCueEntry | undefined {
    const key = `${sessionId}:${callId}`
    const staged = this.pending.get(key)
    this.pending.delete(key)
    return succeeded ? staged : undefined
  }

  /**
   * 在 `tool/ptc-dispatch` 到达时结算子调用；支持无前置 `ptc-dispatch-start` 的协作工具回退。
   * @param sessionId - 所属根会话标识。
   * @param subCallId - PTC 子调用标识。
   * @param seq - `tool/ptc-dispatch` 事件序号。
   * @param name - 工具名称。
   * @param args - 原始工具参数。
   * @param succeeded - 子调用是否成功。
   * @returns 成功时的协作工具记录，失败或非协作工具返回 `undefined`。
   */
  takeOnPtcDispatch(
    sessionId: string,
    subCallId: string,
    seq: SessionSeq,
    name: string,
    args: unknown,
    succeeded: boolean,
  ): PendingToolCueEntry | undefined {
    const staged = this.takeOnResult(sessionId, subCallId, succeeded)
    if (staged !== undefined) return staged
    if (!succeeded || !COLLABORATION_CUE_TOOL_RE.test(name)) return undefined
    return { seq, name, args }
  }

  /**
   * 根据工具生命周期事件暂存或结算协作工具线索，并在确认成功时返回待写入记录。
   * @param sessionId - 当前会话标识。
   * @param event - `tool/call`、`tool/ptc-dispatch-start`、`tool/ptc-dispatch` 或 `tool/result` 事件。
   * @param isOwnSeq - 判断指定事件序号是否属于当前活跃根会话的回调。
   * @returns 仅在协作工具确认成功完成且序号有效时返回待记线索，否则返回 `undefined`。
   */
  observeToolEvent(
    sessionId: string,
    event: Extract<SessionEvent, { type: 'tool/call' | 'tool/ptc-dispatch-start' | 'tool/ptc-dispatch' | 'tool/result' }>,
    isOwnSeq: (seq: SessionSeq) => boolean,
  ): PendingToolCueEntry | undefined {
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      if (isOwnSeq(event.seq)) {
        this.stage(sessionId, event.type === 'tool/call' ? event.data.callId : event.data.subCallId, event.seq, event.data.name, event.data.arguments)
      }
      return undefined
    }
    const settled = event.type === 'tool/ptc-dispatch'
      ? this.takeOnPtcDispatch(
        sessionId, event.data.subCallId, event.seq, event.data.name, event.data.arguments,
        !event.data.isError && event.data.error === undefined,
      )
      : this.takeOnResult(sessionId, event.data.message.toolCallId, event.data.message.isError !== true && event.data.error === undefined)
    return settled !== undefined && isOwnSeq(settled.seq) ? settled : undefined
  }

  /**
   * 清理指定会话残留的未结算协作工具暂存项（用于 `turn/end` 与 `session/disposed`）。
   * @param sessionId - 目标会话标识。
   */
  clearSession(sessionId: string): void {
    const prefix = `${sessionId}:`
    for (const key of [...this.pending.keys()]) {
      if (key.startsWith(prefix)) this.pending.delete(key)
    }
  }

  /** 清空全部暂存项（用于插件卸载）。 */
  clear(): void {
    this.pending.clear()
  }
}

/** 记忆失效/演化操作类型。 */
export type MemoryMutationKind = 'forget' | 'correct' | 'undo' | 'revert'

/** 根会话增量记忆条目记录。 */
export type AddedDeltaEntry = {
  readonly id: MemoryId
  readonly snippet: string
  readonly truncated: boolean
}

/** 根会话 `<core_memory>` KV-Cache 冻结与失效增量投影状态。 */
export type RootCoreProjection = {
  replaceGeneration: number
  workspaceId: string | undefined
  maxRecentBytes: number
  lens: SessionMemoryLens
  announcedLens: SessionMemoryLens
  frozenCoreText: string
  baselineCommitted: boolean
  hasUntrackedHistoryRecall: boolean
  readonly deliveredCoreIds: Set<MemoryId>
  readonly deliveredRecalledIds: Set<MemoryId>
  readonly truncatedCoreIds: Set<MemoryId>
  readonly invalidatedKinds: Map<MemoryId, MemoryMutationKind>
  readonly pendingInvalidations: Map<MemoryId, MemoryMutationKind | undefined>
}

/** 待会话事件提交确认后落账的根会话投影增量。 */
export type PendingRootDelta = {
  readonly messageId: string
  readonly replaceGeneration: number
  readonly workspaceId: string | undefined
  readonly maxRecentBytes: number
  readonly removedIds: readonly MemoryId[]
  readonly clearedInvalidationIds: readonly MemoryId[]
  readonly addedEntries: readonly AddedDeltaEntry[]
}

/** 具备来源形态的召回消息最小结构切片。 */
export type RecallMessageLike = {
  readonly source: { readonly kind: string; readonly form?: unknown }
  readonly content: readonly { readonly type: string; readonly text?: string }[]
}

/** 具备身份与主体来源的文本消息最小结构切片。 */
export type TextMessageLike = {
  readonly id?: unknown
  readonly source: { readonly kind: string; readonly principal?: unknown }
  readonly content: readonly { readonly type: string; readonly text?: string }[]
}

/** 从历史 `<recalled_memory>` 消息中解析出已召回记忆的正文列表，用于后续去重。 */
export function extractRecallTexts(ctx: Context, message: RecallMessageLike, pluginName: string): readonly string[] | undefined {
  if (message.source.kind !== pluginName || message.source.form !== 'recall') return undefined
  const extracted: string[] = []
  for (const block of message.content) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    const jsonText = /<recalled_memory>\s*([\s\S]*?)\s*<\/recalled_memory>/u.exec(block.text)?.[1]?.trim()
    if (jsonText === undefined || jsonText.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(jsonText)
      if (!Array.isArray(parsed)) continue
      const entries: readonly unknown[] = parsed
      for (const entry of entries) {
        if (typeof entry !== 'object' || entry === null) continue
        const text = (entry as { readonly text?: unknown }).text
        if (typeof text === 'string' && text.trim().length > 0) extracted.push(text.trim())
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) ctx.logger.debug('avenlo-memory: unexpected recall block parse error: %s', error)
    }
  }
  return extracted
}

/** 解析失效条目对模型呈现的状态动词；仅展示新替换正文，绝不回显已遗忘旧正文。 */
export function resolveInvalidationVerb(
  store: MemoryStore,
  id: MemoryId,
  view: MemoryView,
  reason: MemoryMutationKind | undefined,
  replacement: ReturnType<MemoryStore['findActiveReplacement']>,
): string {
  if (replacement !== undefined) {
    return reason === 'undo' || reason === 'revert'
      ? `已撤回并恢复为：「${replacement.snippet}」`
      : `已更正为：「${replacement.snippet}」`
  }
  if (view.mutedIds?.has(id) === true) return '本会话已临时忽略'
  if (reason === 'undo' || reason === 'revert') return '已撤回'
  if (reason === 'forget') return '已遗忘'
  return store.get(id) !== undefined || store.findActiveReplacement(id) !== undefined ? '已移出当前范围' : '已遗忘'
}

/** 检查已冻结送达的 `<core_memory>` ID 中是否已有任一条目失效或不再对当前视图可见。 */
export function collectInvalidatedDeliveredCoreIds(
  existing: Pick<RootCoreProjection, 'deliveredCoreIds' | 'invalidatedKinds'>,
  store: MemoryStore,
  view: MemoryView,
): MemoryId[] {
  const invalidated: MemoryId[] = []
  for (const id of existing.deliveredCoreIds) {
    if (existing.invalidatedKinds.has(id) || store.get(id, view) === undefined) {
      invalidated.push(id)
    }
  }
  return invalidated
}

/** 在基线重构（冷启动、压缩换代或核心条目失效重算）后生成最新根会话投影状态。 */
export function buildNextRootCoreProjection(params: {
  readonly existing: RootCoreProjection | undefined
  readonly structuralReset: boolean
  readonly invalidatedCoreIds: readonly MemoryId[]
  readonly replaceGeneration: number
  readonly workspaceKey: string | undefined
  readonly maxRecentBytes: number
  readonly currentLens: SessionMemoryLens
  readonly snap: ReturnType<MemoryStore['renderStableContextSnapshot']>
  readonly session: Agent['session']
  readonly pluginName: string
}): RootCoreProjection {
  const {
    existing, structuralReset, invalidatedCoreIds, replaceGeneration, workspaceKey,
    maxRecentBytes, currentLens, snap, session, pluginName,
  } = params
  const invalidatedSet = new Set<MemoryId>(invalidatedCoreIds)
  const nextPendingInvalidations = new Map<MemoryId, MemoryMutationKind | undefined>()
  const nextInvalidatedKinds = new Map<MemoryId, MemoryMutationKind>()
  if (!structuralReset && existing !== undefined) {
    for (const [id, reason] of existing.pendingInvalidations) nextPendingInvalidations.set(id, reason)
    for (const [id, reason] of existing.invalidatedKinds) nextInvalidatedKinds.set(id, reason)
    for (const id of invalidatedCoreIds) {
      if (!nextPendingInvalidations.has(id)) nextPendingInvalidations.set(id, existing.invalidatedKinds.get(id))
    }
  }
  const prevDeliveredRecalled = new Set<MemoryId>(existing?.deliveredRecalledIds ?? [])
  if (existing !== undefined && existing.baselineCommitted) {
    for (const id of existing.deliveredCoreIds) {
      if (!invalidatedSet.has(id) && !nextPendingInvalidations.has(id) && !snap.coreIds.has(id)) {
        prevDeliveredRecalled.add(id)
      }
    }
  }
  const hasUntrackedHistoryRecall = existing === undefined
    ? hasPriorHistoryRecallOnSurface(session, pluginName)
    : (existing.hasUntrackedHistoryRecall
      || (existing.replaceGeneration !== replaceGeneration && hasPriorHistoryRecallOnSurface(session, pluginName)))
  const baselineCommitted = !structuralReset && existing !== undefined
    ? existing.baselineCommitted
    : hasCommittedCoreOnSurface(session, snap.coreText)
  return {
    replaceGeneration,
    workspaceId: workspaceKey,
    maxRecentBytes,
    lens: currentLens,
    announcedLens: (structuralReset && existing?.announcedLens !== 'incognito') || existing === undefined
      ? currentLens
      : existing.announcedLens,
    frozenCoreText: snap.coreText,
    baselineCommitted,
    hasUntrackedHistoryRecall,
    deliveredCoreIds: new Set(snap.coreIds),
    deliveredRecalledIds: prevDeliveredRecalled,
    truncatedCoreIds: new Set(),
    invalidatedKinds: nextInvalidatedKinds,
    pendingInvalidations: nextPendingInvalidations,
  }
}

/** 生成零旧明文回显的 `<memory_invalidation>` 与冻结期 `<memory_update>` 动态增量块。 */
export function buildRootCorePreStepDeltas(params: {
  readonly store: MemoryStore
  readonly sessionId: Agent['session']['id']
  readonly visibleSeqs: ReadonlySet<number>
  readonly view: MemoryView
  readonly maxRecentBytes: number
  readonly latestUserText: string
  readonly rootProj: RootCoreProjection
  readonly maxInvalidationDelta: number
  readonly maxCoreUpdateDelta: number
}): {
  readonly invalidationBlock: string
  readonly coreUpdateBlock: string
  readonly effectiveDeliveredIds: Set<MemoryId>
  readonly effectiveTruncatedIds: Set<MemoryId>
  readonly pendingRemovedIds: readonly MemoryId[]
  readonly pendingClearedInvalidationIds: readonly MemoryId[]
  readonly pendingAddedEntries: readonly AddedDeltaEntry[]
} {
  const {
    store, sessionId, visibleSeqs, view, maxRecentBytes, latestUserText,
    rootProj, maxInvalidationDelta, maxCoreUpdateDelta,
  } = params
  const effectiveDeliveredIds = new Set<MemoryId>(rootProj.deliveredCoreIds)
  const effectiveTruncatedIds = new Set<MemoryId>(rootProj.truncatedCoreIds)
  const pendingRemovedIds: MemoryId[] = []
  const pendingClearedInvalidationIds: MemoryId[] = []
  const pendingAddedEntries: AddedDeltaEntry[] = []
  let invalidationBlock = ''
  let coreUpdateBlock = ''

  if (rootProj.baselineCommitted) {
    const candidateInvalidations = new Map<MemoryId, MemoryMutationKind | undefined>(rootProj.pendingInvalidations)
    for (const id of rootProj.deliveredCoreIds) {
      if (store.get(id, view) === undefined && !candidateInvalidations.has(id)) {
        candidateInvalidations.set(id, rootProj.invalidatedKinds.get(id))
      }
    }
    const invalidationItems: string[] = []
    for (const [id, reason] of candidateInvalidations) {
      if (invalidationItems.length >= maxInvalidationDelta) break
      pendingClearedInvalidationIds.push(id)
      if (effectiveDeliveredIds.delete(id)) pendingRemovedIds.push(id)
      effectiveTruncatedIds.delete(id)
      const liveReplacement = store.findActiveReplacement(id, view)
      if (liveReplacement !== undefined && !effectiveDeliveredIds.has(liveReplacement.id)) {
        effectiveDeliveredIds.add(liveReplacement.id)
        if (liveReplacement.truncated) effectiveTruncatedIds.add(liveReplacement.id)
        else effectiveTruncatedIds.delete(liveReplacement.id)
        pendingAddedEntries.push(liveReplacement)
      }
      const verb = resolveInvalidationVerb(store, id, view, reason, liveReplacement)
      invalidationItems.push(`${id}(${verb})`)
    }
    if (invalidationItems.length > 0) {
      invalidationBlock = '<memory_invalidation>\n以下先前注入 <core_memory> 的条目已被撤销或更正，请勿继续沿用：'
        + `${invalidationItems.join('；')}\n</memory_invalidation>`
    }
    const newlyAddedCore = store.listActiveCoreCandidates(
      sessionId, visibleSeqs, view, maxRecentBytes,
      latestUserText.length > 0 ? { query: latestUserText } : undefined,
    ).filter(item => !effectiveDeliveredIds.has(item.id)).slice(0, maxCoreUpdateDelta)
    if (newlyAddedCore.length > 0) {
      for (const item of newlyAddedCore) {
        effectiveDeliveredIds.add(item.id)
        if (item.truncated) effectiveTruncatedIds.add(item.id)
        else effectiveTruncatedIds.delete(item.id)
        pendingAddedEntries.push({ id: item.id, snippet: item.text, truncated: item.truncated })
      }
      const lines = newlyAddedCore.map(item => `[${item.category}/${item.scope}] ${item.text}`)
      coreUpdateBlock = '<memory_update>\n以下本会话中途新增或更正的核心记忆已生效（为保护前缀缓存未改写前文 <core_memory>）：'
        + `${lines.join('；')}\n</memory_update>`
    }
  }
  return {
    invalidationBlock,
    coreUpdateBlock,
    effectiveDeliveredIds,
    effectiveTruncatedIds,
    pendingRemovedIds,
    pendingClearedInvalidationIds,
    pendingAddedEntries,
  }
}

/** 在 `user/message` 提交落账后原子清理已通告失效项并同步已送达核心集合。 */
export function applyCommittedRootDelta(proj: RootCoreProjection, pendingDelta: PendingRootDelta): void {
  if (
    proj.replaceGeneration !== pendingDelta.replaceGeneration
    || proj.workspaceId !== pendingDelta.workspaceId
    || proj.maxRecentBytes !== pendingDelta.maxRecentBytes
  ) {
    return
  }
  for (const removedId of pendingDelta.removedIds) {
    proj.deliveredCoreIds.delete(removedId)
    proj.truncatedCoreIds.delete(removedId)
    proj.invalidatedKinds.delete(removedId)
  }
  for (const clearedId of pendingDelta.clearedInvalidationIds) {
    proj.pendingInvalidations.delete(clearedId)
    proj.invalidatedKinds.delete(clearedId)
  }
  for (const added of pendingDelta.addedEntries) {
    proj.deliveredCoreIds.add(added.id)
    if (added.truncated) proj.truncatedCoreIds.add(added.id)
    else proj.truncatedCoreIds.delete(added.id)
  }
}

/** 为语音通话与指定存活根会话拼装有界（<=1200 字 / <=3600 字节）的脱敏记忆摘要与近期笔记。 */
export function renderVoiceAndRecentForSession(
  ctx: Context, store: MemoryStore, sessionId: string, visible: ReadonlySet<number>,
): string {
  const agents = ctx.get('agents')
  const agent = agents?.list().find(candidate => candidate.session.id === sessionId)
  if (agent === undefined || !isLiveNonSubagentRoot(agents, agent)) return ''
  try {
    const view = store.applySessionPolicyToView(memoryView(ctx, agent.session.id))
    const maxTotalChars = 1200, maxTotalBytes = 3600
    const summary = store.renderVoiceSummary(view, 10, 900)
    const sepChars = summary.length > 0 ? 1 : 0
    const remainingChars = maxTotalChars - summary.length - sepChars
    if (remainingChars <= 0) return summary.slice(0, maxTotalChars)
    const summaryBytes = Buffer.byteLength(summary, 'utf8')
    const remainingBytes = Math.max(0, Math.min(maxTotalBytes - summaryBytes - sepChars, remainingChars * 3))
    const renderOpts = { excludeDomains: ['project', 'study'] as const }
    let recent = remainingBytes > 0 ? store.renderRecent(agent.session.id, visible, view, remainingBytes, renderOpts) : ''
    if (recent.length > remainingChars) {
      const scaled = Math.min(remainingBytes - 1, Math.floor((Buffer.byteLength(recent, 'utf8') * remainingChars) / recent.length))
      recent = scaled > 0 ? store.renderRecent(agent.session.id, visible, view, scaled, renderOpts) : ''
      if (recent.length > remainingChars) recent = store.renderRecent(agent.session.id, visible, view, remainingChars, renderOpts)
    }
    return [summary, recent].filter(Boolean).join('\n')
  } catch (error) {
    ctx.logger.debug('avenlo-memory: renderForSession degraded (%s): %s', sessionId, error)
    return ''
  }
}

/** 为继承父会话历史事件的 fork 子代理初始化已投射记忆集合与隐私染污标记。 */
export function seedForkSubagentPrivacy(
  ctx: Context, store: MemoryStore, rootSessionId: SessionId, rootCoreProjections: Map<SessionId, RootCoreProjection>,
  inheritedEventCount: number, seededProjectedIds: Set<MemoryId>,
): boolean {
  if (inheritedEventCount <= 0) return false
  try {
    const rootApproved = store.listApproved(memoryView(ctx, rootSessionId))
    const rootProj = rootCoreProjections.get(rootSessionId)
    const relevantRows = rootProj?.baselineCommitted === true && !rootProj.hasUntrackedHistoryRecall
      ? rootApproved.filter(row => rootProj.deliveredCoreIds.has(row.id) || rootProj.deliveredRecalledIds.has(row.id))
      : rootApproved
    let inheritedPrivacy = false
    for (const row of relevantRows) {
      seededProjectedIds.add(row.id)
      if ((row.domain ?? 'daily') === 'daily' || needsSensitiveConfirmation(row.text, row.source.detail)) inheritedPrivacy = true
    }
    return inheritedPrivacy
  } catch (error) {
    ctx.logger.debug('avenlo-memory: fork subagent privacy view unavailable (%s): %s', rootSessionId, error)
    return true
  }
}

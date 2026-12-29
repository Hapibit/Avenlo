/** `agent/pre-step` 与 `user/message` 共享的回合身份、工作区可读名、表面检测与非阻塞复用晋升调度辅助。 */

import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import type { SessionEvent, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { computeBM25SingleTermIdf, createBM25ScoredIndex } from './bm25.ts'
import { isUserCorrectionOrDissatisfaction } from './confirmation-policy.ts'
import { needsSensitiveConfirmation } from './evolution.ts'
import { escapeXmlAngles, isAbortError, pickDefined, sliceSafeUtf16, touchLruMap } from './internal-helpers.ts'
import { CORE_UPDATE_HEADER, type CoreUpdateBudgetEntry } from './prestep-token-budget.ts'
import { hasPersonalFactRecallEvidence } from './personal-fact-query.ts'
import { formatProspectiveReminderBlock, type ProspectiveMatchContext } from './prospective-memory.ts'
import {
  computeAdoptedMemoryIds, computeAdoptionBlameWeights, type CausalOutcomeTracker, type RetrievalFeedbackKind,
} from './retrieval-harness.ts'
import type { MemoryStore } from './store.ts'
import { isSessionSource } from './store-evolution.ts'
import { expandRecallQuery } from './store-recall-bm25.ts'
import { isAgentInReadOnlyPlanMode, isLiveNonSubagentRoot } from './subagent-bridge.ts'
export { isAgentInReadOnlyPlanMode }
import { isSycophanticFiller } from './surprise-fade.ts'
import type {
  MemoryContradictionPair, MemoryDomain, MemoryId, MemoryPetDigestOptions, MemoryRecord, MemoryView, SessionMemoryLens,
} from './types.ts'
import type { PreStepV3Enrichment } from './v3-companion.ts'
import { memoryView } from './workspace.ts'

/** 未归一化原始词法分低于此阈值时触发 `LOW_EVIDENCE_ABSTAIN`。 */
export const LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD = 1.2
/** 混合/语义通道原始余弦相似度低于此阈值且词法证据不足时触发 `LOW_EVIDENCE_ABSTAIN`（高于 `0.25` 向量噪声下限）。 */
export const LOW_EVIDENCE_RAW_SEMANTIC_THRESHOLD = 0.45
/** 缺少原始词法与语义分时的安全回退得分门槛。 */
export const LOW_EVIDENCE_FALLBACK_SCORE_THRESHOLD = 0.05

/** 缺少 `sessionQuery` 时单会话内存观察事件镜像硬顶；超限即释放缓冲并按来源不完整 Fail-Closed。 */
export const MAX_FALLBACK_OBSERVED_EVENTS = 2_000

const TRIVIAL_PRE_RECALL_QUERIES = new Set([
  '继续', '继续吧', '好的', '好', '嗯', '嗯嗯', '行', '是的', '对', '收到', '谢谢', '可以',
  'ok', 'okay', 'yes', 'yep', 'sure', 'continue', 'go on', 'thanks', 'thx', 'nice', 'cool',
  'thanks a lot', 'thanks so much', 'thank you so much', 'thank you very much', 'many thanks',
])

const TRIVIAL_GRATITUDE_ACK_RE = new RegExp([
  String.raw`^(?:(?:got\s+it|ok(?:ay)?|sure|sounds?\s+good|noted|copy\s+that|roger|`,
  String.raw`thanks?(?:\s+you)?(?:\s+(?:a\s+lot|so\s+much|very\s+much))?|many\s+thanks|appreciate\s+it|`,
  String.raw`收到|明白(?:了|啦)?|了解|知道(?:了|啦)?|好的|谢谢(?:你|啦|了)?|感谢|多谢)[，,、!！。.~？?\s]*)+$`,
].join(''), 'iu')

/** 判断用户输入是否为无需触发跨轮检索与前瞻富化的极短应答、连接词或致谢确认。 */
export function isTrivialPreRecallQuery(text: string): boolean {
  const normalized = text.trim().replaceAll(/[。，,！!？?.…~～\s]+$/gu, '').toLowerCase()
  return normalized.length < 2
    || TRIVIAL_PRE_RECALL_QUERIES.has(normalized)
    || TRIVIAL_GRATITUDE_ACK_RE.test(normalized)
}

/** 统一判定 `agent/pre-step` 是否应执行历史记忆预召回与 V3 富化检索（无痕模式、空文本、极短应答或寒暄奉承一律短路）。 */
export function shouldRunPreStepRecall(lens: SessionMemoryLens, text: string): boolean {
  return lens !== 'incognito' && text.length > 0 && !isTrivialPreRecallQuery(text) && !isSycophanticFiller(text)
}

/** 将 `getPetDigest` 可选参数归一化为稳定缓存键 `(maxItems:windowDays)`，与 `buildPetDigestSnapshot` 边界严格一致。 */
export function normalizePetDigestCacheKey(options?: MemoryPetDigestOptions): string {
  const rawMax = options?.maxItems
  const maxItems = rawMax !== undefined && Number.isFinite(rawMax) ? Math.min(12, Math.max(1, Math.trunc(rawMax))) : 3
  const rawWindow = options?.windowDays
  const windowDays = rawWindow !== undefined && Number.isFinite(rawWindow) ? Math.min(30, Math.max(1, Math.trunc(rawWindow))) : 7
  return `${String(maxItems)}:${String(windowDays)}`
}

/** 检测会话可见面上是否已出现过历史 recall 或记忆工具查询结果，用于避免重复全量注入。 */
export function hasPriorHistoryRecallOnSurface(session: Agent['session'], pluginName: string): boolean {
  return session.deriveMessages().some((message) => {
    if (message.role === 'user') {
      const kind: string = message.source.kind
      return kind === pluginName && message.content.some(b => b.type === 'text' && b.text.includes('<recalled_memory>'))
    }
    return message.role === 'tool' && message.content.some(b => b.type === 'text' && b.text.includes('"records":'))
  })
}

/** 检测会话最新 `runtime-context` 消息是否已携带指定稳定 `<core_memory>` 文本。 */
export function hasCommittedCoreOnSurface(session: Agent['session'], coreText: string): boolean {
  if (coreText.length === 0) return true
  const surfaceMessages = session.deriveMessages()
  for (let idx = surfaceMessages.length - 1; idx >= 0; idx -= 1) {
    const message = surfaceMessages[idx]
    if (message === undefined || message.role !== 'user') continue
    const entrySourceKind: string = message.source.kind
    if (entrySourceKind !== 'runtime-context') continue
    return message.content.some(b => b.type === 'text' && b.text.includes(coreText))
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

/**
 * 收集当前轮次已进入模型可见上下文（核心记忆、历史已召回记忆、当前对话窗口原话、或近期已召回文本去重集）的记忆 ID，
 * 仅用于四态元认知门控证据核验，不改变 `<recalled_memory>` 的去重与注入策略。
 * @param params - 当前会话 ID、可见消息序号、活跃记忆、已送达核心/召回 ID 与近期已召回文本集合。
 * @returns 已在模型上下文内可见的去重记忆 ID 集合。
 */
export function collectInContextEpistemicIds(params: {
  readonly sessionId: SessionId
  readonly visibleSeqs: ReadonlySet<number>
  readonly approvedRecords: readonly MemoryRecord[]
  readonly deliveredCoreIds: ReadonlySet<MemoryId>
  readonly deliveredRecalledIds?: ReadonlySet<MemoryId> | undefined
  readonly recentRecalledTexts?: ReadonlySet<string> | undefined
}): ReadonlySet<MemoryId> {
  const { sessionId, visibleSeqs, approvedRecords, deliveredCoreIds, deliveredRecalledIds, recentRecalledTexts } = params
  const ids = new Set<MemoryId>(deliveredCoreIds)
  if (deliveredRecalledIds !== undefined) {
    for (const id of deliveredRecalledIds) ids.add(id)
  }
  for (const record of approvedRecords) {
    if (ids.has(record.id) || record.mastery === 'mastered' || record.mastery === 'resolved') continue
    const inCurrentWindow = isSessionSource(record.source)
      && record.source.sessionId === sessionId
      && record.source.seqs.some(seq => visibleSeqs.has(seq))
    if (inCurrentWindow) {
      ids.add(record.id)
      continue
    }
    if (recentRecalledTexts !== undefined && recentRecalledTexts.size > 0) {
      const trimmed = record.text.trim()
      if (recentRecalledTexts.has(trimmed) || recentRecalledTexts.has(`[historical] ${trimmed}`)) {
        ids.add(record.id)
      }
    }
  }
  return ids
}

/**
 * 仅在已送达 `<core_memory>` 或模型上下文可见集合内做扩展 BM25 与个人事实槽位关键词匹配，避免 `pre-step` 重复全库 `store.search`。
 * @param store - 记忆存储。
 * @param deliveredIds - 已送达核心或上下文可见记忆 ID 集合。
 * @param view - 当前记忆视图。
 * @param query - 本轮用户查询。
 * @param limit - 最多返回条数。
 * @returns 命中的已送达或上下文可见记录列表。
 */
export function matchDeliveredCoreRecords(
  store: MemoryStore,
  deliveredIds: ReadonlySet<MemoryId>,
  view: MemoryView,
  query: string,
  limit = 4,
  corpusSize?: number,
): MemoryRecord[] {
  if (deliveredIds.size === 0 || query.trim().length < 2) return []
  const delivered: MemoryRecord[] = []
  for (const id of deliveredIds) {
    const rec = store.get(id, view)
    if (rec !== undefined && rec.mastery !== 'mastered' && rec.mastery !== 'resolved') delivered.push(rec)
  }
  if (delivered.length === 0) return []
  const minLexicalScore = resolveLowEvidenceLexicalThreshold(corpusSize ?? delivered.length)
  const bm25 = createBM25ScoredIndex(delivered.map(record => ({ record, content: record.text })))
  const matched = bm25(expandRecallQuery(query) ?? query)
    .filter(entry => entry.lexicalScore >= minLexicalScore)
    .slice(0, limit)
    .map(entry => entry.document.record)
  const seen = new Set(matched.map(record => record.id))
  for (const record of delivered) {
    if (matched.length >= limit) break
    if (seen.has(record.id) || !hasPersonalFactRecallEvidence(record.text, query)) continue
    seen.add(record.id)
    matched.push(record)
  }
  return matched
}

/**
 * 在 `turn/end` 记录检索反馈，并在正向反馈（`hit_helpful` / `causal_verified_pass` / `causal_generic_pass`）达到复用阈值时触发短期→长期晋升。
 * @param params - 反馈种类、记录 ID、可选采纳集与归因权重、只读标记及在途任务追踪器。
 * @returns 无返回值。
 */
export function settleTurnEndFeedbackAndPromotion(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly kind: RetrievalFeedbackKind
  readonly ids: readonly MemoryId[]
  readonly domain?: MemoryDomain | undefined
  readonly adoptedRecordIds?: readonly MemoryId[] | undefined
  readonly recordWeights?: Readonly<Record<string, number>> | undefined
  readonly readOnly: boolean
  readonly allowShortTermPromotion?: boolean | undefined
  readonly signal: AbortSignal
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
}): void {
  const {
    ctx, store, kind, ids, domain, adoptedRecordIds, recordWeights,
    readOnly, allowShortTermPromotion = true, signal, trackInFlight,
  } = params
  if (ids.length === 0) return
  const cap = kind === 'causal_regression' ? 8 : 5
  const cappedIds = ids.slice(0, cap)
  store.recordRetrievalFeedback(
    { kind, ...pickDefined({ domain, adoptedRecordIds, recordWeights }), recordIds: cappedIds },
    { readOnly },
  )
  const isPositive = kind === 'hit_helpful' || kind === 'causal_verified_pass' || kind === 'causal_generic_pass'
  if (!readOnly && allowShortTermPromotion && !signal.aborted && isPositive) {
    void trackInFlight(
      store.promoteShortTermOnFeedback(cappedIds, signal).catch((error: unknown) => {
        if (signal.aborted || isAbortError(error)) return
        ctx.logger.debug('avenlo-memory: turn/end short-term promotion skipped: %s', error)
      }),
    )
  }
}

/**
 * 按当前可见有效记忆语料规模动态校准未归一化词法最低门槛：
 * 小库因 `smoothedDocs = Math.max(N, 3)` 压低单唯一词项 IDF，按 `min(1.2, singleTermIdf * 0.75)` 缩放；
 * 未提供语料规模或大库回落至 `LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD`（`1.2`）。
 * @param corpusSize - 可选当前可见有效记忆条数。
 * @returns 当前语料对应的未归一化词法证据阈值。
 */
export function resolveLowEvidenceLexicalThreshold(corpusSize?: number): number {
  if (corpusSize === undefined || !Number.isFinite(corpusSize) || corpusSize <= 0) {
    return LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD
  }
  return Math.min(LOW_EVIDENCE_RAW_LEXICAL_THRESHOLD, computeBM25SingleTermIdf(corpusSize) * 0.75)
}

/**
 * 解析 `pre-step` 元认知门控所需的最高命中分与低证据弃权阈值：
 * 优先校验未归一化 `topRawLexicalScore`（按语料规模动态校准，大库封顶 `1.2`）与可选 `topSemanticScore`（阈值 `0.45`）——
 * 任一通道达标或已有已送达/同窗上下文命中即放行，两者均偏弱时强制保留未归一化低分以防 `baseFactor = 0.5` 归一化击穿 `LOW_EVIDENCE_ABSTAIN`；
 * 二者均缺失时安全回退至 `topScore`（`0.05`）。
 * @param recalledOutcome - 本轮预召回结果（含命中 ID、可选 `topScore`、`topRawLexicalScore` 与 `topSemanticScore`）。
 * @param options - 可选证据判定覆盖（个人事实槽位命中、当前有效语料条数与已送达上下文命中标记）。
 * @returns 传入 `buildPreStepEnrichment` 的 `topHitScore` 与 `minHitScore`；无命中时返回空对象。
 */
export function resolvePreStepAbstainScore(recalledOutcome: {
  readonly ids: readonly MemoryId[]
  readonly topScore?: number | undefined
  readonly topRawLexicalScore?: number | undefined
  readonly topSemanticScore?: number | undefined
}, options?: {
  readonly personalFactEvidence?: boolean | undefined
  readonly corpusSize?: number | undefined
  readonly groundedContextHit?: boolean | undefined
}): { readonly topHitScore?: number; readonly minHitScore?: number } {
  const lexicalThreshold = resolveLowEvidenceLexicalThreshold(options?.corpusSize)
  if (options?.groundedContextHit === true) {
    return { topHitScore: lexicalThreshold, minHitScore: lexicalThreshold }
  }
  if (recalledOutcome.ids.length === 0) return {}
  if (options?.personalFactEvidence === true) {
    return { topHitScore: lexicalThreshold, minHitScore: lexicalThreshold }
  }
  const lex = recalledOutcome.topRawLexicalScore
  const sem = recalledOutcome.topSemanticScore
  const hasLex = typeof lex === 'number' && Number.isFinite(lex)
  const hasSem = typeof sem === 'number' && Number.isFinite(sem)
  if (hasLex && lex >= lexicalThreshold) {
    return { topHitScore: lex, minHitScore: lexicalThreshold }
  }
  if (hasSem && sem >= LOW_EVIDENCE_RAW_SEMANTIC_THRESHOLD) {
    return { topHitScore: sem, minHitScore: LOW_EVIDENCE_RAW_SEMANTIC_THRESHOLD }
  }
  if (hasLex) {
    return { topHitScore: lex, minHitScore: lexicalThreshold }
  }
  if (hasSem) {
    return { topHitScore: sem, minHitScore: LOW_EVIDENCE_RAW_SEMANTIC_THRESHOLD }
  }
  if (typeof recalledOutcome.topScore === 'number' && Number.isFinite(recalledOutcome.topScore)) {
    return { topHitScore: recalledOutcome.topScore, minHitScore: LOW_EVIDENCE_FALLBACK_SCORE_THRESHOLD }
  }
  return {}
}

/**
 * 在 `agent/pre-step` 热路径执行前瞻触发器延迟持久化匹配（`{ deferPersist: true }` + `scheduleL0`）与 V3 元认知门控富化，确保 `pre-step` 零同步 `BEGIN IMMEDIATE` 写入。
 * @param params - 存储实例、当前轮文本、命中记录、冲突对、视图、只读标志与预召回得分摘要。
 * @returns 合并前瞻提醒块后的完整 {@link PreStepV3Enrichment} 结果。
 */
export async function runPreStepV3EnrichmentWithDeferredProspective(params: {
  readonly store: MemoryStore
  readonly userText: string
  readonly hits: readonly MemoryRecord[]
  readonly contradictions: readonly MemoryContradictionPair[]
  readonly readOnly: boolean
  readonly sessionId: SessionId
  readonly view: MemoryView
  readonly turnId?: string | undefined
  readonly workspaceName?: string | undefined
  readonly personalFactEvidence?: boolean | undefined
  readonly corpusSize?: number | undefined
  readonly groundedContextHit?: boolean | undefined
  readonly recalledOutcome: {
    readonly ids: readonly MemoryId[]
    readonly topScore?: number | undefined
    readonly topRawLexicalScore?: number | undefined
    readonly topSemanticScore?: number | undefined
  }
}): Promise<PreStepV3Enrichment> {
  const {
    store, userText, hits, contradictions, readOnly, sessionId, view, turnId, workspaceName,
    personalFactEvidence, corpusSize, groundedContextHit, recalledOutcome,
  } = params
  const abstain = resolvePreStepAbstainScore(recalledOutcome, { personalFactEvidence, corpusSize, groundedContextHit })
  const scope = view.workspaceId !== undefined
    ? { kind: 'workspace' as const, workspaceId: view.workspaceId }
    : { kind: 'session' as const, sessionId }
  const workspaceId = view.workspaceId === undefined ? undefined : String(view.workspaceId)
  const enrichmentBase = {
    userText, hits, contradictions, readOnly: true, sessionId: String(sessionId), view, scope,
    ...pickDefined({ workspaceId, workspaceName, turnId, topHitScore: abstain.topHitScore, minHitScore: abstain.minHitScore }),
  }
  if (readOnly || userText.trim().length === 0) return store.v3.buildPreStepEnrichment(enrichmentBase)

  const matchContext: ProspectiveMatchContext = {
    userText, sessionId: String(sessionId), ...pickDefined({ workspaceId, workspaceName, turnId }),
  }
  const deferredMatches = await store.v3.prospective.matchAndMarkFired(matchContext, { deferPersist: true })
  if (deferredMatches.length > 0 || store.v3.prospective.hasPendingFired()) {
    store.scheduleL0('prospective-fired-flush', async () => { await store.v3.prospective.flushPendingFired() })
  }
  const enrichment = await store.v3.buildPreStepEnrichment(enrichmentBase)
  const prospectiveBlock = formatProspectiveReminderBlock(deferredMatches)
  const block = prospectiveBlock.length > 0 && !enrichment.block.includes('<prospective_reminder>')
    ? [prospectiveBlock, enrichment.block].filter(Boolean).join('\n')
    : enrichment.block
  return {
    ...enrichment,
    block,
    prospectiveMatches: deferredMatches.length > 0 ? deferredMatches : enrichment.prospectiveMatches,
  }
}

/**
 * 在 `turn/end` 按实质性回合门控计算采纳集合（禁止 `"ok"`/`"好的"`/`"谢谢"` 等短应答或纠错回合批量标记采纳），
 * 并向 MemoHarness 提交带采纳加权归因（`1.0` 采纳 vs `0.25` 仅注入）的检索反馈与短期晋升。
 * @param params - 会话上下文、存储、因果追踪器、回合文本与候选召回记录集合。
 * @returns 无返回值。
 */
export function evaluateAndSettleTurnAdoptionFeedback(params: {
  readonly ctx: Context
  readonly store: MemoryStore
  readonly causalTracker: CausalOutcomeTracker
  readonly sessionId: SessionId
  readonly turn: number
  readonly reasonKind: string
  readonly userText: string
  readonly assistantParts: readonly string[]
  readonly toolArgParts: readonly string[]
  readonly candidateRecords: readonly MemoryRecord[]
  readonly readOnly: boolean
  readonly signal: AbortSignal
  readonly trackInFlight: <T>(task: Promise<T>) => Promise<T>
}): void {
  const {
    ctx, store, causalTracker, sessionId, turn, reasonKind, userText,
    assistantParts, toolArgParts, candidateRecords, readOnly, signal, trackInFlight,
  } = params
  const assistantJoined = assistantParts.join('\n').trim()
  const userTrimmed = userText.trim()
  const turnToolCalls = causalTracker.getToolCalls(sessionId, turn)
  const hasTurnToolError = turnToolCalls.some(call => call.isError)
  const succeededToolNames = [...new Set(
    turnToolCalls.filter(call => call.settled && !call.isError).map(call => call.name),
  )]
  const assistantSubstantive = assistantJoined.length >= 24 && !isTrivialPreRecallQuery(assistantJoined)
  const userBlocked = userTrimmed.length > 0 && (isTrivialPreRecallQuery(userTrimmed) || isUserCorrectionOrDissatisfaction(userTrimmed))
  const isSubstantiveTurn = (assistantSubstantive || toolArgParts.length > 0 || succeededToolNames.length > 0) && !userBlocked
  const singleDomain = candidateRecords.length > 0
    && candidateRecords.every(r => r.domain !== undefined && r.domain === candidateRecords[0]?.domain)
    ? candidateRecords[0]?.domain
    : undefined
  const { adoptedIds, unadoptedIds } = candidateRecords.length === 0 || !isSubstantiveTurn
    ? { adoptedIds: [] as MemoryId[], unadoptedIds: [] as MemoryId[] }
    : computeAdoptedMemoryIds(assistantJoined, toolArgParts, candidateRecords, { succeededToolNames })
  const injectedIds = candidateRecords.map(r => r.id)
  const pinnedIds = new Set<MemoryId>(injectedIds.filter(id => store.isPinned(id)))
  const causalDecision = causalTracker.evaluateTurn({
    sessionId, turn, reasonKind, injectedIds, pinnedIds, adoptedIds, unadoptedIds,
  })
  if (candidateRecords.length === 0) return
  const emit = (
    kind: RetrievalFeedbackKind,
    ids: readonly MemoryId[],
    allowShortTermPromotion = true,
    extra?: { readonly adoptedRecordIds?: readonly MemoryId[]; readonly recordWeights?: Readonly<Record<string, number>> },
  ): void => {
    settleTurnEndFeedbackAndPromotion({
      ctx, store, kind, ids, domain: singleDomain, readOnly, allowShortTermPromotion, signal, trackInFlight,
      ...pickDefined({ adoptedRecordIds: extra?.adoptedRecordIds, recordWeights: extra?.recordWeights }),
    })
  }
  if (causalDecision.kind === 'causal_verified_pass') {
    emit('causal_verified_pass', causalDecision.positiveIds, true, { adoptedRecordIds: adoptedIds })
    emit('hit_unadopted', causalDecision.unadoptedIds, false)
  } else if (causalDecision.kind === 'causal_generic_pass') {
    emit('causal_generic_pass', causalDecision.positiveIds, true, { adoptedRecordIds: adoptedIds })
    emit('hit_unadopted', causalDecision.unadoptedIds, false)
  } else if (causalDecision.kind === 'causal_regression') {
    const blameWeights = computeAdoptionBlameWeights(injectedIds, adoptedIds, pinnedIds)
    const targetIds = blameWeights.size > 0 ? [...blameWeights.keys()] : causalDecision.penalizedIds
    const recordWeights = blameWeights.size > 0 ? Object.fromEntries(blameWeights) : undefined
    emit('causal_regression', targetIds, false, pickDefined({ adoptedRecordIds: adoptedIds, recordWeights }))
  } else if (causalDecision.kind === 'fallback_surface') {
    if (isSubstantiveTurn) {
      emit('hit_helpful', causalDecision.helpfulIds, true, { adoptedRecordIds: adoptedIds })
      emit('hit_unadopted', causalDecision.unadoptedIds, false)
    } else if (!userBlocked && !hasTurnToolError && reasonKind === 'completed') {
      emit('hit_helpful', injectedIds, false, { adoptedRecordIds: [] })
    }
  }
}

const COLLABORATION_CUE_TOOL_RE = /^avenlo_(?:graph|explain)_/u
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
  frozenBaselineText?: string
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
    const safeSnippet = escapeXmlAngles(replacement.snippet)
    return reason === 'undo' || reason === 'revert'
      ? `已撤回并恢复为：「${safeSnippet}」`
      : `已更正为：「${safeSnippet}」`
  }
  if (view.mutedIds?.has(id) === true) return '本会话已临时忽略'
  if (reason === 'undo' || reason === 'revert') return '已撤回'
  if (reason === 'forget') return '已遗忘'
  return store.get(id) !== undefined || store.findActiveReplacement(id) !== undefined ? '已移出当前范围' : '已遗忘'
}

/** 在结构性基线重构（首轮冷启动、无痕恢复、压缩换代、工作区或预算变更）后生成最新根会话投影状态。 */
export function buildNextRootCoreProjection(params: {
  readonly existing: RootCoreProjection | undefined
  readonly replaceGeneration: number
  readonly workspaceKey: string | undefined
  readonly maxRecentBytes: number
  readonly currentLens: SessionMemoryLens
  readonly snap: ReturnType<MemoryStore['renderStableContextSnapshot']>
  readonly session: Agent['session']
  readonly pluginName: string
}): RootCoreProjection {
  const {
    existing, replaceGeneration, workspaceKey,
    maxRecentBytes, currentLens, snap, session, pluginName,
  } = params
  const prevDeliveredRecalled = new Set<MemoryId>(existing?.deliveredRecalledIds ?? [])
  if (existing !== undefined && existing.baselineCommitted) {
    for (const id of existing.deliveredCoreIds) {
      if (!existing.invalidatedKinds.has(id) && !existing.pendingInvalidations.has(id) && !snap.coreIds.has(id)) {
        prevDeliveredRecalled.add(id)
      }
    }
  }
  const hasUntrackedHistoryRecall = existing === undefined
    ? hasPriorHistoryRecallOnSurface(session, pluginName)
    : (existing.hasUntrackedHistoryRecall
      || (existing.replaceGeneration !== replaceGeneration && hasPriorHistoryRecallOnSurface(session, pluginName)))
  const baselineCommitted = hasCommittedCoreOnSurface(session, snap.text)
  return {
    replaceGeneration,
    workspaceId: workspaceKey,
    maxRecentBytes,
    lens: currentLens,
    announcedLens: existing === undefined || existing.announcedLens !== 'incognito'
      ? currentLens
      : existing.announcedLens,
    frozenCoreText: snap.coreText,
    frozenBaselineText: snap.text,
    baselineCommitted,
    hasUntrackedHistoryRecall,
    deliveredCoreIds: new Set(snap.coreIds),
    deliveredRecalledIds: prevDeliveredRecalled,
    truncatedCoreIds: new Set(),
    invalidatedKinds: new Map<MemoryId, MemoryMutationKind>(),
    pendingInvalidations: new Map<MemoryId, MemoryMutationKind | undefined>(),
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
  readonly coreUpdateEntries: readonly CoreUpdateBudgetEntry<MemoryId>[]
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
  const coreUpdateEntries: CoreUpdateBudgetEntry<MemoryId>[] = []
  let invalidationBlock = ''
  let coreUpdateBlock = ''

  if (rootProj.baselineCommitted) {
    const candidateInvalidations = new Map<MemoryId, MemoryMutationKind | undefined>(rootProj.pendingInvalidations)
    for (const id of rootProj.deliveredCoreIds) {
      if ((rootProj.invalidatedKinds.has(id) || store.get(id, view) === undefined) && !candidateInvalidations.has(id)) {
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
      invalidationItems.push(`${escapeXmlAngles(id)}(${escapeXmlAngles(verb)})`)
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
        const line = `[${escapeXmlAngles(item.category)}/${escapeXmlAngles(item.scope)}] ${escapeXmlAngles(item.text)}`
        coreUpdateEntries.push({ id: item.id, line })
      }
      coreUpdateBlock = `<memory_update>\n${CORE_UPDATE_HEADER}\n${coreUpdateEntries.map(entry => entry.line).join('\n')}\n</memory_update>`
    }
  }
  return {
    invalidationBlock,
    coreUpdateBlock,
    coreUpdateEntries,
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
    if (remainingChars <= 0) return sliceSafeUtf16(summary, maxTotalChars)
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

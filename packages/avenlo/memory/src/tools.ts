/** 模型工具只操作所属 Session 的真实来源；批准结果由 Host 问答接收。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { memoryId } from './durable.ts'
import { validateToolQuotedEvidence } from './decision-decoder.ts'
import { assertSafeWorkspaceMetadataPaths } from './code-grounding.ts'
import type { MemoryStore } from './store.ts'
import type { MemoryHost } from './approval.ts'
import { pickDefined, sliceSafeUtf16 } from './internal-helpers.ts'
import type { MemoryDomain, MemoryId, MemoryMastery, MemoryProposal, MemoryRecallStrategy, MemoryRecord, MemoryScope, MemorySource, MemoryView } from './types.ts'
import { buildConflictGroupId, resolveMemoryConflict, sameExactScope, scopeSpecificityRank } from './memory-governance.ts'
import { evaluateMemoryAdmission } from './memory-admission.ts'
import { extractDeterministicSlotKey, extractEntityKeys, normalizeFactSlotKey } from './slots.ts'
import { rerankRecallCandidates } from './llm-index.ts'
import { inferMemoryMetadata, PROMISE_DEFAULT_TTL_MS } from './confirmation-policy.ts'
import { canonicalFact, defaultScope, includesPlan, isExplicitPromiseText, isTemporaryMemory, needsSensitiveConfirmation, refuseSecrets, sameFact, visible } from './evolution.ts'
import { hasSameLanguageZeroOverlap, isKnowledgeBaseDuplicateText, isRelatedReplacementTarget, matchesWrite, matchesForget, matchesMerge, matchesReplacement, passesSemanticSafetyGate, refuseDeniedWrite } from './authority.ts'
import {
  assertExpectedMemoryRevMatches, attachSearchRecordRev, splitExpectedRevArg, toSearchOutputRecord,
} from './authority-replacement-guards.ts'
import { memoryView } from './workspace.ts'
import { selectDueStudyReviews } from './store-context-renderers.ts'
import { formatDueStudySearchRecords } from './study-overview.ts'
import { createLiveMemoryToolControl, isAgentInReadOnlyPlanMode } from './subagent-bridge.ts'
import { isOwnerSource, isSkydiveContinuation } from './sources.ts'
import {
  companionRoutingHintForMemoryText, normalizeMemoryDraftArgs, normalizeMemoryForgetArgs, normalizeMemoryIndexArgs,
  normalizeMemoryReviewArgs, normalizeMemorySearchArgs, normalizeMemoryWriteArgs, normalizeRecentNoteArgs, normalizeStudyReviewArgs,
} from './tools-arg-aliases.ts'
import {
  buildMemoryWriteParameters, describeWrite, MEMORY_DRAFT_PARAMETERS, MEMORY_FORGET_OUTPUT, MEMORY_FORGET_PARAMETERS,
  MEMORY_INDEX_OUTPUT, MEMORY_INDEX_PARAMETERS, MEMORY_REVIEW_PARAMETERS, MEMORY_SEARCH_OUTPUT,
  MEMORY_SEARCH_PARAMETERS, MEMORY_STUDY_REVIEW_PARAMETERS, MEMORY_TOOL_DESCRIPTIONS, MEMORY_TOOL_OUTPUT,
  MEMORY_WRITE_OUTPUT, RECENT_NOTE_PARAMETERS,
} from './tools-schemas.ts'

/** `standard` 与 `super-agent` 预设静态冻结注册的 7 个核心长期记忆工具（`chat` 预设额外注册草稿与近期要点工具）。 */
export const STANDARD_CORE_MEMORY_TOOLS: ReadonlySet<string> = new Set([
  'avenlo_memory_search',
  'avenlo_memory_remember',
  'avenlo_memory_correct',
  'avenlo_memory_forget',
  'avenlo_memory_index',
  'avenlo_memory_study_review',
  'avenlo_memory_review',
])

const toOptId = (id?: string): MemoryId | undefined => (id === undefined ? undefined : memoryId(id))

/** 从一条 `user/message` 会话事件提取已核验文本（直连用户消息、已核验 ASR 或桌宠消息）。 */
export function readVerifiedUserEventText(
  ctx: Context,
  sessionId: string,
  event: SessionEvent,
  options?: { readonly allowEmptyUserText?: boolean; readonly rejectCompanionPrefix?: boolean },
): string | undefined {
  if (event.type !== 'user/message') return undefined
  const src = event.data.source
  if (isSkydiveContinuation(src)) return undefined
  if (src.kind === 'user' && !(options?.rejectCompanionPrefix && 'principal' in src && src.principal !== undefined)) {
    const text = event.data.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
    if (options?.rejectCompanionPrefix && text.startsWith('[avenlo-companion:')) return undefined
    return (options?.allowEmptyUserText || text.length > 0) ? text : undefined
  }
  const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
  if (messageId === undefined) return undefined
  if (src.kind === 'avenlo-voice' && !('principal' in src && src.principal !== undefined)) {
    const verified = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(sessionId, messageId)?.trim()
    return verified !== undefined && verified.length > 0 ? verified : undefined
  }
  const sourceKind: string = src.kind
  if (sourceKind === 'avenlo-pet' && !('principal' in src && src.principal !== undefined)) {
    const verified = ctx.get('avenloPetPresence')?.verifiedPetTextForMessage?.(sessionId, messageId)?.trim()
    return verified !== undefined && verified.length > 0 ? verified : undefined
  }
  return undefined
}

const ownInputText = (agent: Agent, event: SessionEvent): string | undefined =>
  agent.session.isOwnSeq(event.seq)
    ? readVerifiedUserEventText(agent.ctx, agent.session.id, event, { allowEmptyUserText: false, rejectCompanionPrefix: true })
    : undefined

function assertNotFictionalOrKbDuplicate(category: string, nature: string, text: string, detail: string): void {
  if (category === 'user_fact' && nature === 'fictional') {
    throw new ToolArgsError(['memory: user_fact 不能标记为 fictional（角色/模拟设定请使用 ai_background，真实用户事实请使用 reported 或 observed）。'])
  }
  if (isKnowledgeBaseDuplicateText(text, detail)) {
    throw new Error('memory: 已由工作区知识库索引的原始文档片段或引用元数据（.avenlo/knowledge / verifiedSource / sha256）不应重复抄录进长期记忆。下一步建议：需要查阅文档原文时直接调用 avenlo_kb_search / avenlo_kb_read，仅在用户表达个人长期偏好或明确决策结论时再精炼写入长期记忆。')
  }
}

const SHORT_USER_AFFIRMATION_RE = new RegExp([
  String.raw`^(?:对|是的?|没错|确实|记下来|记下|记住(?:这个|这条|它|这个坑|这个错因)?|就按这个记|好的?|可以|`,
  String.raw`ok|yes|yep|got it|remember that|save this)[，。,.!！?\s]*`,
  String.raw`(?:记下来|记下|记住(?:这个|这条|它|这个坑|这个错因)?|保存(?:下来|一下)?)?[，。,.!！?\s]*$`,
].join(''), 'iu')

function precedingVerifiedToolDiagnosticText(events: readonly SessionEvent[], inputSeq: number): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev === undefined || ev.seq >= inputSeq) continue
    if (ev.type === 'user/message') break
    if (ev.type !== 'tool/result') continue
    const sourceKind: unknown = ev.data.message.source.kind
    if (sourceKind !== 'tool') continue
    const callId = ev.data.message.toolCallId
    if (ev.data.message.source.callId !== callId) continue
    const matchingCall = events.findLast(
      candidate => candidate.type === 'tool/call' && candidate.seq < ev.seq && candidate.data.callId === callId,
    )
    if (
      matchingCall?.type !== 'tool/call'
      || matchingCall.data.name.startsWith('avenlo_memory_')
      || matchingCall.data.name === 'avenlo_recent_note'
    ) {
      continue
    }
    const textParts = ev.data.message.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map(block => block.text)
    if (ev.data.error !== undefined) {
      const errDetail = ev.data.error.reason?.trim()
      if (errDetail !== undefined && errDetail.length > 0) {
        textParts.push(errDetail)
      }
    }
    const joined = sliceSafeUtf16(textParts.join('\n').trim(), 360)
    if (joined.length === 0) continue
    try {
      refuseSecrets(joined)
      return joined
    } catch {
      continue
    }
  }
  return undefined
}

/** 原始来源绑定当前任务输入；接受现有 owner 入口、已核验桌宠输入及已核验实时语音 ASR 输入直写。 */
function sourceOf(agent: Agent, events: readonly SessionEvent[], detail: string, nature: MemorySource['nature'], seq?: number, callId?: string) {
  const inputs = events.filter(event => ownInputText(agent, event) !== undefined)
  const call = events.findLast(event => event.type === 'tool/call' && event.data.callId === callId)
  const turnStart = call?.type === 'tool/call' ? events.findLast(event => event.type === 'turn/start' && event.data.turn === call.data.turn) : undefined
  let resolvedSeq = seq
  if (resolvedSeq === undefined && inputs.length !== 1) {
    const hasLoggedTurn = turnStart !== undefined && call !== undefined
    const current = hasLoggedTurn
      ? inputs.filter(event => event.seq > turnStart.seq && event.seq < call.seq)
      : []
    const latestCurrent = current.at(-1)
    if (latestCurrent !== undefined) {
      resolvedSeq = latestCurrent.seq
    } else {
      const refEvents = hasLoggedTurn ? inputs.slice(-8) : []
      const refs = refEvents.map(event => ({
        seq: event.seq,
        text: (ownInputText(agent, event) ?? '').slice(0, 120),
      }))
      throw new Error(
        'memory: 本会话并非只有一条用户输入，请从下方 source_refs 中选择对应用户原话的 seq 填入 source_seq 后重试'
        + `（若 source_refs 为空，请确认当前处于用户消息触发的回合内）。source_refs=${JSON.stringify(refs)}`,
      )
    }
  }
  const invalidInputMsg =
    'memory: source_seq 必须指向当前会话的真实用户输入。下一步建议：请核对本会话真实用户消息的 seq'
    + '（勿使用助手回复、工具结果或未核验语音/桌宠消息的 seq），或省略 source_seq 以获取可用 source_refs 列表后重试。'
  const input = resolvedSeq === undefined ? inputs[0] : inputs.find(event => event.seq === resolvedSeq)
  if (input?.type !== 'user/message') throw new Error(invalidInputMsg)
  const verifiedText = readVerifiedUserEventText(agent.ctx, agent.session.id, input, {
    allowEmptyUserText: false,
    rejectCompanionPrefix: true,
  })
  if (verifiedText === undefined) throw new Error(invalidInputMsg)
  const text = verifiedText
  const srcKind: string = input.data.source.kind
  const owner = (srcKind === 'user' && input.data.source.kind === 'user' && isOwnerSource(input.data.source))
    || srcKind === 'avenlo-pet'
    || srcKind === 'avenlo-voice'
  const direct = owner && turnStart !== undefined && call !== undefined && input.seq > turnStart.seq && input.seq < call.seq
  const later = inputs
    .filter(event => event.seq > input.seq && (call === undefined || event.seq < call.seq))
    .map(event => ownInputText(agent, event) ?? '')
    .filter(Boolean)
    .join('\n')
  const diagnosticAnchor = text.length <= 28 && SHORT_USER_AFFIRMATION_RE.test(text)
    ? precedingVerifiedToolDiagnosticText(events, input.seq)
    : undefined
  return { source: { sessionId: agent.session.id, seqs: [input.seq], detail, nature }, sourceSeq: input.seq, text, later, direct,
    ownUserSeqs: inputs.map(event => event.seq), ...pickDefined({ diagnosticAnchor }) }
}

const CONFLICT_POLARITY_RE = new RegExp([
  String.raw`(?:不(?:喜欢|用|要|喝|吃|住|再|去|支持)|讨厌|忌口|过敏|禁用|禁止|严禁|避免|戒掉|改为|改用|换成|不再|`,
  String.raw`never|hate|avoid|forbid|no\s+longer|allergic|don't|instead\s+of)`,
].join(''), 'iu')

const CONFLICT_IDENT_STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'not', 'now', 'use', 'uses', 'using',
  'used', 'our', 'your', 'project', 'instead', 'never', 'avoid', 'hate', 'like', 'prefer', 'always',
])

function extractConflictTerms(text: string): string[] {
  const out: string[] = []
  for (const tok of text.normalize('NFKC').toLowerCase().match(/[a-z][a-z0-9._-]{1,31}/gu) ?? []) {
    if (!CONFLICT_IDENT_STOP.has(tok)) out.push(`tok:${tok}`)
  }
  return out
}

function hasConflictOverlap(
  text: string, canon: string, domain: MemoryDomain, slot: string | undefined, factSlot: string | undefined,
  entities: ReadonlySet<string>, hasPolarity: boolean, row: MemoryRecord,
): boolean {
  if (canonicalFact(row.text) === canon) return false
  if (sameFact(text, row) || includesPlan(text, row)) return true
  const rowDomain = row.domain ?? domain
  const rowSlot = row.slotKey ?? extractDeterministicSlotKey(row.text, rowDomain, row.kind)
  if (slot !== undefined && rowSlot !== undefined && slot === rowSlot) return true
  if (factSlot !== undefined) {
    const rowFactSlot = normalizeFactSlotKey(row.text, {
      domain: rowDomain, ...pickDefined({ kind: row.kind, slotKey: rowSlot }),
    })
    if (rowFactSlot === factSlot) return true
  }
  if (entities.size === 0) return false
  const rowEnts = [
    ...extractEntityKeys({
      text: row.text, ...pickDefined({ topic: row.topic, tags: row.tags, globs: row.globs, slotKey: rowSlot }),
    }),
    ...extractConflictTerms(row.text),
  ]
  return rowEnts.some(key => entities.has(key)) && (hasPolarity || CONFLICT_POLARITY_RE.test(row.text))
}

/** 在一个 Agent scope 注册工具，返回幂等的登记清理函数。 */
export function registerMemoryTools(
  agent: Agent, store: MemoryStore, host: MemoryHost, lifetime: AbortSignal,
  observe: (id: SessionId, signal: AbortSignal) => Promise<{ events: readonly SessionEvent[]; [Symbol.dispose](): void }>,
  recallOptions?: {
    readonly toolFilter?: 'core' | 'all'
    readonly getRecallStrategy?: () => MemoryRecallStrategy
    readonly readBailianKey?: () => Promise<string | undefined>
    readonly onSearchExecuted?: (info: {
      readonly sessionId: SessionId
      readonly query: string
      readonly hitCount: number
      readonly readOnly: boolean
      readonly domain?: MemoryDomain
      readonly recordIds: readonly MemoryId[]
    }) => void
  },
): () => void {
  const control = createLiveMemoryToolControl(agent, lifetime)
  const assertWritableInPlanMode = (): void => {
    if (isAgentInReadOnlyPlanMode(agent.ctx, agent)) {
      throw new Error('memory: 只读规划模式禁止修改长期记忆。')
    }
  }
  const resolveToolView = (): MemoryView =>
    store.applySessionPolicyToView(memoryView(agent.ctx, agent.session.id))
  const readVerifiedEvidence = async (
    detail: string, nature: MemorySource['nature'], signal: AbortSignal,
    seq?: number, callId?: string, candidateText?: string, checkDeniedWrite = true,
  ) => {
    using observation = await observe(agent.session.id, signal)
    control(agent, signal)
    const evidence = sourceOf(agent, observation.events, detail, nature, seq, callId)
    if (checkDeniedWrite) { refuseDeniedWrite(evidence.text); refuseDeniedWrite(evidence.later) }
    refuseSecrets(evidence.text); refuseSecrets(detail)
    if (candidateText !== undefined) refuseSecrets(candidateText)
    return evidence
  }
  const hasGroundedSource = (sourceText: string, candidateText: string): boolean =>
    passesSemanticSafetyGate([sourceText], candidateText) && !hasSameLanguageZeroOverlap([sourceText], candidateText)
  const definitions = [
    defineTool({
      name: 'avenlo_memory_index',
      isConcurrencySafe: () => true,
      timeoutMs: 10_000,
      description: MEMORY_TOOL_DESCRIPTIONS.index,
      parameters: MEMORY_INDEX_PARAMETERS,
      output: MEMORY_INDEX_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        const args = normalizeMemoryIndexArgs(rawArgs)
        await store.syncIfStaleOnDisk({ readOnly: true }).catch((error: unknown) => {
          signal.throwIfAborted()
          agent.ctx.logger.warn('[avenlo-memory] index syncIfStaleOnDisk degraded: %s', error instanceof Error ? error.message : String(error))
          return false
        })
        signal.throwIfAborted()
        const view = resolveToolView()
        const report = store.inspectHealth(view)
        const filtered = args.domain === undefined
          ? report.topicBuckets
          : report.topicBuckets.filter(bucket => bucket.domain === args.domain)
        const buckets = filtered.map(({ bucket, domain, count, coreCount, hint }) => ({ bucket, domain, count, coreCount, hint }))
        const activeCount = report.summary.activeCount, bucketCount = buckets.length
        return {
          result: JSON.stringify({
            activeCount, bucketCount,
            health: { score: report.score, grade: report.grade, summary: report.summary },
            buckets,
          }),
          activeCount, bucketCount, buckets,
        }
      },
    }),
    defineTool({
      name: 'avenlo_memory_search',
      isConcurrencySafe: () => true,
      timeoutMs: 30_000,
      description: MEMORY_TOOL_DESCRIPTIONS.search,
      parameters: MEMORY_SEARCH_PARAMETERS,
      output: MEMORY_SEARCH_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        const args = normalizeMemorySearchArgs(rawArgs)
        const readOnly = isAgentInReadOnlyPlanMode(agent.ctx, agent)
        const view = resolveToolView()
        const requestedLimit = args.limit ?? 5
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 20) {
          throw new ToolArgsError(['memory: limit 必须为 1 到 20 之间的整数（如 limit: 5）。下一步建议：请将 limit 调整为 1–20 的整数或省略 limit 使用默认值 5 后重试。'])
        }
        const recallStrategy = recallOptions?.getRecallStrategy?.() ?? 'model-first'
        const topicFilter = typeof args.topic === 'string' && args.topic.trim().length > 0
          ? args.topic.trim().toLocaleLowerCase()
          : undefined
        if (args.due_study_only === true) {
          await store.syncIfStaleOnDisk({ readOnly: true }).catch((error: unknown) => {
            signal.throwIfAborted()
            agent.ctx.logger.debug('[avenlo-memory] due-study search sync degraded: %s', error instanceof Error ? error.message : String(error))
            return false
          })
          signal.throwIfAborted()
          const queryFilter = args.query.trim().toLocaleLowerCase()
          const filteredDue = selectDueStudyReviews(
            store.listApproved(view),
            requestedLimit,
            Date.now(),
            record => (args.category === undefined || record.category === args.category)
              && (topicFilter === undefined || (record.topic ?? '').toLocaleLowerCase().includes(topicFilter))
              && (queryFilter.length === 0
                || (record.topic ?? '').toLocaleLowerCase().includes(queryFilter)
                || record.text.toLocaleLowerCase().includes(queryFilter)
                || (record.errorTag ?? '').toLocaleLowerCase().includes(queryFilter)),
          )
          const dirMtimeMemo = new Map<string, number>()
          const displayRecords = formatDueStudySearchRecords(filteredDue, record => store.isRecordCodeDrifted(record, dirMtimeMemo))
          recallOptions?.onSearchExecuted?.({
            sessionId: agent.session.id, query: args.query, hitCount: displayRecords.length, readOnly,
            recordIds: displayRecords.map(r => r.id), domain: 'study',
          })
          const recall = { mode: 'keyword' as const, reason: 'due-study-queue' }
          return {
            ...recall,
            result: JSON.stringify({ ...recall, records: displayRecords }),
            records: displayRecords.map(toSearchOutputRecord),
          }
        }
        const needsRerankPool = recallStrategy !== 'lexical'
        const fetchLimit = needsRerankPool ? Math.min(20, Math.max(requestedLimit * 3, 12)) : requestedLimit
        const outcome = await store.recallDetailed(
          args.query, view, args.category, fetchLimit, signal,
          { readOnly, skipUsage: needsRerankPool, ...pickDefined({ domain: args.domain, topic: topicFilter }) },
        )
        const filteredPool = outcome.records.filter((record) => {
          if (args.domain !== undefined && record.domain !== args.domain) return false
          if (topicFilter !== undefined && !(record.topic ?? '').toLocaleLowerCase().includes(topicFilter)) return false
          return true
        })
        let filteredRecords = filteredPool.slice(0, requestedLimit)
        const listwiseTriggerCount = store.getRetrievalHarnessState().knobs.listwiseTriggerCount
        if (filteredPool.length >= listwiseTriggerCount && recallStrategy !== 'lexical') {
          const resolvedEmb = store.getResolvedEmbedding()
          const reranked = await rerankRecallCandidates({
            ctx: agent.ctx, agent, store, query: args.query, records: filteredPool, limit: requestedLimit,
            recallStrategy, embeddingMode: resolvedEmb.mode, signal,
            ...pickDefined({
              bailianRegion: resolvedEmb.mode === 'bailian' ? resolvedEmb.region : undefined,
              readBailianKey: recallOptions?.readBailianKey,
              isScopeAuthorized: resolvedEmb.mode === 'bailian' || resolvedEmb.mode === 'remote'
                ? resolvedEmb.isScopeAuthorized : undefined,
            }),
          }).catch((error: unknown) => {
            signal.throwIfAborted()
            agent.ctx.logger.debug('[avenlo-memory] rerank degraded: %s', error instanceof Error ? error.message : String(error))
            return { records: filteredRecords, rerankedBy: 'none' as const }
          })
          filteredRecords = reranked.records
        }
        if (!readOnly && needsRerankPool && filteredRecords.length > 0) {
          filteredRecords = await store.recordMatchedUsage(filteredRecords.map(r => r.id), view, signal)
        }
        const dirMtimeMemo = new Map<string, number>()
        const displayRecords = filteredRecords.map(record =>
          attachSearchRecordRev(record, store.isRecordCodeDrifted(record, dirMtimeMemo)))
        recallOptions?.onSearchExecuted?.({
          sessionId: agent.session.id, query: args.query, hitCount: displayRecords.length, readOnly,
          recordIds: displayRecords.map(r => r.id), ...pickDefined({ domain: args.domain }),
        })
        const crossWorkspaceReferences = args.cross_workspace === true
          ? store.recallCrossWorkspace(args.query, view, Math.min(requestedLimit, 5)).map(({ record, sourceWorkspaceId }) => ({
            id: record.id, workspaceId: sourceWorkspaceId, category: record.category, domain: record.domain ?? 'project',
            text: `[OTHER_WORKSPACE_REFERENCE: NON-BINDING | workspace:${sourceWorkspaceId}] ${record.text}`,
          }))
          : undefined
        const recall = { mode: outcome.mode, ...pickDefined({ reason: outcome.reason }) }
        return {
          ...recall,
          result: JSON.stringify({ ...recall, records: displayRecords, ...pickDefined({ crossWorkspaceReferences }) }),
          records: displayRecords.map(toSearchOutputRecord),
        }
      },
    }),
    ...(['remember', 'correct'] as const).map(operation => defineTool({
      name: operation === 'remember' ? 'avenlo_memory_remember' : 'avenlo_memory_correct',
      description: operation === 'remember' ? MEMORY_TOOL_DESCRIPTIONS.remember : MEMORY_TOOL_DESCRIPTIONS.correct,
      parameters: buildMemoryWriteParameters(operation),
      output: MEMORY_WRITE_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const { expectedRev, restArgs } = splitExpectedRevArg(rawArgs, operation)
        const args = normalizeMemoryWriteArgs(restArgs, operation)
        assertNotFictionalOrKbDuplicate(args.category, args.nature, args.text, args.detail)
        if (operation === 'correct' && (args.replaces === undefined || args.replaces.trim().length === 0)) {
          throw new ToolArgsError(['memory: correct requires replaces（必须为非空记忆条目 ID）。下一步建议：请先调用 avenlo_memory_search 检索已有记忆获取真实条目 id，再将其填入 replaces 后重试 avenlo_memory_correct。'])
        }
        const view = resolveToolView()
        if ((args.derived_from ?? []).some(id => view.mutedIds?.has(memoryId(id)) === true)) {
          throw new Error('memory: derived_from 引用了当前会话已临时忽略的记忆条目，无法关联。')
        }
        const evidence = await readVerifiedEvidence(args.detail, args.nature, signal, args.source_seq, exec.rootCallId, args.text)
        assertSafeWorkspaceMetadataPaths(
          pickDefined({ globs: args.globs, artifactRef: args.artifact_ref }),
          store.resolveWorkspaceRoot(view.workspaceId),
        )
        const old = args.replaces === undefined ? undefined : store.get(memoryId(args.replaces), view)
        if (args.replaces !== undefined && old === undefined) {
          throw new Error('memory: 更正目标无效或不可见。下一步建议：请先调用 avenlo_memory_search 查得当前有效的真实条目 id，再将其填入 replaces 后重试。')
        }
        if (old !== undefined) assertExpectedMemoryRevMatches(expectedRev, old)
        const groundingTexts = evidence.diagnosticAnchor === undefined
          ? [evidence.text]
          : [evidence.text, evidence.diagnosticAnchor]
        if (args.quote !== undefined || args.evidence !== undefined) {
          const quoteCheck = validateToolQuotedEvidence({
            verifiedTexts: groundingTexts,
            ...pickDefined({ quote: args.quote, evidence: args.evidence }),
          })
          if (!quoteCheck.ok) throw new Error(quoteCheck.reason)
        }
        if (args.replaces !== undefined && old !== undefined && old.category !== args.category) {
          throw new Error('memory: 跨分类覆写被拒绝，目标与新提案的 category 必须一致。下一步建议：请确保 category 与更正目标一致，或改用 avenlo_memory_remember 新增独立条目。')
        }
        if (
          args.replaces !== undefined
          && old !== undefined
          && !passesSemanticSafetyGate(groundingTexts, args.text)
        ) {
          throw new Error('memory: 原话未授权更正这个目标。下一步建议：请确认 source_seq 指向包含明确更正意图的真实用户原话，并确保 text 忠实反映用户新表述（无极性反转或原话未提及实体）后再重试。')
        }
        if (
          args.replaces !== undefined
          && old !== undefined
          && !matchesReplacement(evidence.text, args.text, old)
          && !isRelatedReplacementTarget(evidence.text, args.text, old, {
            directOwnerUtterance: evidence.direct,
            proposedCategory: args.category,
          })
        ) {
          throw new Error('memory: 原话与拟更正的旧记忆无主题关联，已拒绝静默覆盖无关长期记忆。下一步建议：请核对 replaces ID 是否正确，或改用 avenlo_memory_remember 新增独立条目。')
        }
        if (
          args.merge === undefined
          && args.replaces === undefined
          && !matchesWrite(evidence.text, args.text)
          && !passesSemanticSafetyGate(groundingTexts, args.text)
        ) {
          throw new Error('memory: 原话与要保存的正文不匹配，未写入。下一步建议：请核对 source_seq 是否指向对应的真实用户原话，并将 text 改为忠实于用户原话的事实表述（勿写入问句、假设、极性反转或原话未提及的实体）后重试。')
        }
        if (args.merge !== undefined) {
          const targets = args.merge.map(id => store.get(memoryId(id), view))
          if (targets.some(row => row !== undefined && row.category !== args.category)) {
            throw new Error('memory: 跨分类合并被拒绝，所有待合并目标的 category 必须与新提案一致。')
          }
          if (targets.some(row => row === undefined) || !matchesMerge(evidence.text, args.text, targets.filter(row => row !== undefined))) {
            throw new Error('memory: 合并必须由原话支持完整新正文并关联每个目标。下一步建议：请先调用 avenlo_memory_search 确认所有待合并的真实有效条目 id，并确保 source_seq 对应的用户原话支持合并后的完整 text。')
          }
        }
        let scope: MemoryScope
        if (args.scope === undefined) {
          // 省略 scope 且命中同槽旧卡时默认继承不弱于默认推断的旧卡作用域（避免无故从 session/workspace 静默升为 global，且不吞掉显式 workspace 声明）。
          const inferredDefaultScope = defaultScope(evidence.text, view, args.expires_at)
          const matchedSlotCard = old ?? (
            args.merge === undefined
              ? store.listApproved(view).find(row => row.category === args.category && sameFact(args.text, row))
              : undefined
          )
          scope = matchedSlotCard !== undefined
            && visible(matchedSlotCard.scope, view)
            && args.expires_at === undefined
            && (old !== undefined || scopeSpecificityRank(matchedSlotCard.scope) >= scopeSpecificityRank(inferredDefaultScope))
            ? matchedSlotCard.scope
            : inferredDefaultScope
        } else if (old !== undefined && args.scope === old.scope.kind && visible(old.scope, view)) {
          scope = old.scope
        } else if (args.scope === 'workspace') {
          if (view.workspaceId === undefined) throw new ToolArgsError(['memory: 官方工作区未就绪或当前会话未加入工作区。下一步建议：请将 scope 改为 session 或 global，或省略 scope 由系统自动判定后重试。'])
          scope = { kind: 'workspace', workspaceId: view.workspaceId }
        } else {
          scope = args.scope === 'global' ? { kind: 'global' } : { kind: 'session', sessionId: view.sessionId }
        }
        const isPromise = isExplicitPromiseText(args.text) || isExplicitPromiseText(evidence.text)
        if (args.expires_at !== undefined && scope.kind !== 'session' && !isPromise) {
          throw new ToolArgsError(['memory: 带到期时间的临时记忆不能扩大到其他会话。下一步建议：请将 scope 设为 session（或省略 scope），若需跨会话保留请移除 expires_at 后重试。'])
        }
        if (isTemporaryMemory(evidence.text) && scope.kind === 'workspace') throw new ToolArgsError(['memory: 用户近况不能扩大到工作区范围。下一步建议：请将 scope 设为 session（或省略 scope）后重试。'])
        const effectiveExpiresAt = args.expires_at ?? (
          isPromise && (scope.kind === 'global' || scope.kind === 'workspace')
            ? new Date(Date.now() + PROMISE_DEFAULT_TTL_MS).toISOString()
            : undefined
        )
        const inheritOldMeta = operation === 'correct' && old !== undefined
        const domainChanged = inheritOldMeta && args.domain !== undefined && args.domain !== old.domain
        const prelimMeta = inferMemoryMetadata({
          text: args.text,
          category: args.category,
          scopeKind: scope.kind,
          detail: args.detail,
          ...pickDefined({
            domain: args.domain ?? (inheritOldMeta ? old.domain : undefined),
            kind: args.kind ?? (inheritOldMeta && !domainChanged ? old.kind : undefined),
            topic: args.topic ?? (inheritOldMeta && !domainChanged ? old.topic : undefined),
          }),
        })
        // 防范 Foresight Bias：模型工具绝不允许直接将学习域记忆标为 `mastered` 跳过 FSRS-6 跨间隔复测。
        const masteryDowngraded = prelimMeta.domain === 'study' && args.mastery === 'mastered'
        const safeMastery: MemoryMastery | undefined = args.mastery === undefined
          ? undefined
          : (masteryDowngraded ? 'reviewing' : args.mastery)
        const inferredMeta = safeMastery === undefined ? prelimMeta : { ...prelimMeta, mastery: safeMastery }
        const groundedByOwnerTextAlone = args.merge !== undefined
          ? true
          : args.replaces !== undefined && old !== undefined
            ? (matchesReplacement(evidence.text, args.text, old)
              || (
                hasGroundedSource(evidence.text, args.text)
                && isRelatedReplacementTarget(evidence.text, args.text, old, {
                  directOwnerUtterance: evidence.direct,
                  proposedCategory: args.category,
                })
              ))
            : (matchesWrite(evidence.text, args.text) || hasGroundedSource(evidence.text, args.text))
        const reliesOnDiagnosticAnchor = evidence.diagnosticAnchor !== undefined && !groundedByOwnerTextAlone
        const trustTier = evidence.direct && !reliesOnDiagnosticAnchor ? 'T0_OWNER' : 'T1_CONFIRMED'
        const activeSnapshot = store.listApproved(view)
        const nowIso = new Date(Date.now()).toISOString()
        const replacesId = toOptId(args.replaces), mergeIds = args.merge?.map(memoryId)
        const admissionSourceKind: string = (evidence.source as MemorySource).kind ?? 'session'
        const admissionProposal: Parameters<typeof evaluateMemoryAdmission>[0] = {
          text: args.text, category: args.category, domain: inferredMeta.domain, kind: inferredMeta.kind,
          scope, source: evidence.source, sourceKind: admissionSourceKind, trustTier, evidence: { direct: evidence.direct },
          ...pickDefined({ topic: inferredMeta.topic, tags: args.tags, replaces: replacesId, merge: mergeIds }),
        }
        const admission = evaluateMemoryAdmission(
          admissionProposal,
          activeSnapshot,
          { scope, explicitOwnerConfirmed: evidence.direct },
        )
        if (admission.decision === 'discard_noise' && replacesId === undefined && mergeIds === undefined) {
          const payload = { discarded: true, decision: admission.decision, score: admission.score, reasons: admission.reasons }
          return { result: JSON.stringify(payload), state: 'cancelled' as const }
        }
        if (admission.decision === 'reinforce_existing' && replacesId === undefined && mergeIds === undefined
          && admission.matchedRecordId !== undefined) {
          const matchedRow = activeSnapshot.find(row => row.id === admission.matchedRecordId)
          if (evidence.direct && !reliesOnDiagnosticAnchor && matchedRow !== undefined && matchedRow.category === args.category
            && matchedRow.expiresAt === effectiveExpiresAt && (args.scope === undefined || matchedRow.scope.kind === scope.kind)
            && CONFLICT_POLARITY_RE.test(args.text) === CONFLICT_POLARITY_RE.test(matchedRow.text)
            && (args.derived_from === undefined || args.derived_from.length === 0)
            && !needsSensitiveConfirmation(args.text, args.detail)) {
            const reinforced = await store.reinforceExisting(admission.matchedRecordId, signal)
            if (reinforced !== undefined) {
              const hint = operation === 'remember' ? companionRoutingHintForMemoryText(args.text) : undefined
              return describeWrite({ state: 'active', record: reinforced, duplicate: true }, hint)
            }
          }
        }
        const candSlot = extractDeterministicSlotKey(args.text, inferredMeta.domain, inferredMeta.kind)
        const candFactSlot = normalizeFactSlotKey(args.text, {
          domain: inferredMeta.domain, ...pickDefined({ kind: inferredMeta.kind, slotKey: candSlot }),
        })
        const candCanon = canonicalFact(args.text), candPol = CONFLICT_POLARITY_RE.test(args.text)
        const candEnts = new Set([
          ...extractEntityKeys({
            text: args.text, ...pickDefined({ topic: inferredMeta.topic, tags: args.tags, globs: args.globs, slotKey: candSlot }),
          }),
          ...extractConflictTerms(args.text),
        ])
        const explicitTargetSet = new Set<MemoryId>([
          ...(replacesId !== undefined ? [replacesId] : []),
          ...(mergeIds ?? []),
        ])
        let candidateConflictPeer: MemoryRecord | undefined
        let autoSupersedePeer: MemoryRecord | undefined
        const allowCoexistIds: MemoryId[] = []
        for (const row of activeSnapshot) {
          if (row.category !== args.category || explicitTargetSet.has(row.id)) continue
          if (!hasConflictOverlap(args.text, candCanon, inferredMeta.domain, candSlot, candFactSlot, candEnts, candPol, row)) continue
          const arb = resolveMemoryConflict(
            {
              text: args.text, scope, source: evidence.source, trustTier, createdAt: nowIso,
              domain: inferredMeta.domain, kind: inferredMeta.kind,
              ...pickDefined({ slotKey: candSlot ?? candFactSlot, topic: inferredMeta.topic }),
            },
            row, { ownerConfirmed: evidence.direct },
          )
          if (arb.decision === 'scoped_coexist') {
            allowCoexistIds.push(row.id)
            continue
          }
          if (old === undefined && mergeIds === undefined && replacesId === undefined) {
            if (
              autoSupersedePeer === undefined
              && sameExactScope(row.scope, scope)
              && row.expiresAt === effectiveExpiresAt
              && (arb.decision === 'auto_supersede_evolve'
                || (arb.decision === 'authority_override' && arb.evolutionPrimitive === 'correct'))
            ) {
              autoSupersedePeer = row
            } else if (
              candidateConflictPeer === undefined
              && (arb.decision === 'flag_ambiguous_conflict'
                || (arb.decision === 'authority_override' && arb.evolutionPrimitive !== 'correct'))
            ) {
              candidateConflictPeer = row
            }
          }
        }
        const effectiveReplacesId = replacesId ?? (candidateConflictPeer === undefined ? autoSupersedePeer?.id : undefined)
        const effectiveOld = old ?? (candidateConflictPeer === undefined ? autoSupersedePeer : undefined)
        const conflictGroupId = candidateConflictPeer !== undefined
          ? (candidateConflictPeer.conflictGroupId ?? buildConflictGroupId(candidateConflictPeer.id, memoryId(`tool:${args.category}`)))
          : undefined
        const evolutionIntent = operation === 'correct'
          ? (args.evolution_intent ?? 'change')
          : (args.evolution_intent ?? (effectiveReplacesId !== undefined || mergeIds !== undefined ? 'change' : undefined))
        const proposal: MemoryProposal = {
          category: args.category, text: args.text, source: evidence.source, scope,
          domain: inferredMeta.domain, kind: inferredMeta.kind, mastery: inferredMeta.mastery, facets: inferredMeta.facets,
          trustTier,
          tier: admission.tier,
          reusableKind: admission.reusableKind,
          valueScore: admission.score,
          ...pickDefined({
            topic: inferredMeta.topic, contextCondition: inferredMeta.contextCondition,
            tags: args.tags ?? (inheritOldMeta && old.tags !== undefined ? [...old.tags] : undefined),
            globs: args.globs ?? (inheritOldMeta ? old.globs : undefined),
            artifactRef: args.artifact_ref ?? (inheritOldMeta ? old.artifactRef : undefined),
            anchoredPaths: inheritOldMeta && old.anchoredPaths !== undefined ? [...old.anchoredPaths] : undefined,
            errorTag: inheritOldMeta ? old.errorTag : undefined,
            sourceRef: inheritOldMeta && old.sourceRef !== undefined ? { ...old.sourceRef } : undefined,
            expiresAt: effectiveExpiresAt,
            replaces: effectiveReplacesId, merge: mergeIds, derivedFrom: args.derived_from?.map(memoryId),
            conflictGroupId, evolutionIntent,
          }),
        }
        const tempToGlobalEscalation = scope.kind === 'global'
          && isTemporaryMemory(evidence.text, args.expires_at)
          && !(old !== undefined && old.scope.kind === 'global')
        const scopeUpgradeToGlobal = scope.kind === 'global' && (
          (old !== undefined && old.scope.kind !== 'global')
          || (args.merge ?? []).some((id) => {
            const target = store.get(memoryId(id), view)
            return target !== undefined && target.scope.kind !== 'global'
          })
          || (args.derived_from ?? []).some((id) => {
            const parent = store.get(memoryId(id), view)
            return parent !== undefined && parent.scope.kind !== 'global'
          })
        )
        const zeroOverlapParaphrase = hasSameLanguageZeroOverlap(groundingTexts, args.text)
        const confirmation = !evidence.direct || reliesOnDiagnosticAnchor || needsSensitiveConfirmation(args.text, args.detail)
          || (effectiveOld !== undefined && needsSensitiveConfirmation(effectiveOld.text, effectiveOld.source.detail))
          || tempToGlobalEscalation
          || scopeUpgradeToGlobal
          || zeroOverlapParaphrase
        const expectedRecordRev = operation === 'correct' && old !== undefined && expectedRev !== undefined
          ? { recordId: old.id, expectedRev }
          : undefined
        const result = await host.write(
          proposal,
          view,
          {
            agent, signal, view, verifiedSourceText: evidence.text,
            ...pickDefined({
              expectedRecordRev,
              allowCoexistIds: allowCoexistIds.length > 0 ? allowCoexistIds : undefined,
            }),
          },
          confirmation,
        )
        const described = describeWrite(result, operation === 'remember' ? companionRoutingHintForMemoryText(args.text) : undefined)
        if (!masteryDowngraded || 'cancelled' in result) return described
        const parsedResult = JSON.parse(described.result) as Record<string, unknown>
        return {
          ...described,
          result: JSON.stringify({
            ...parsedResult,
            notice: 'study 域不可跳过间隔复测直接标为 mastered，已按规则记录为 reviewing。',
            degradedReason: 'study_mastery_requires_spaced_review',
          }),
        }
      },
    })),
    defineTool({
      name: 'avenlo_memory_draft',
      description: MEMORY_TOOL_DESCRIPTIONS.draft,
      parameters: MEMORY_DRAFT_PARAMETERS,
      output: MEMORY_WRITE_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeMemoryDraftArgs(rawArgs)
        assertNotFictionalOrKbDuplicate(args.category, args.nature, args.text, args.detail)
        const view = resolveToolView()
        if ((args.derived_from ?? []).some(id => view.mutedIds?.has(memoryId(id)) === true)) {
          throw new Error('memory: derived_from 引用了当前会话已临时忽略的记忆条目，无法关联。')
        }
        const evidence = await readVerifiedEvidence(args.detail, args.nature, signal, args.source_seq, exec.rootCallId, args.text)
        const semanticallyGrounded = hasGroundedSource(evidence.text, args.text)
        if (args.replaces !== undefined) {
          const old = store.get(memoryId(args.replaces), view)
          if (old === undefined) {
            throw new ToolArgsError(['memory: 未找到目标记忆，请先调用 avenlo_memory_search 核对 ID（replaces 必须为当前会话可见的活跃记忆 ID；若仅新增草稿请省略 replaces）。'])
          }
          if (old.category !== args.category) {
            throw new ToolArgsError([`memory: 跨分类更正被拒绝，请保持 category 一致（目标条目 category="${old.category}"，当前传入 "${args.category}"）。下一步建议：请将 category 改为 "${old.category}"，或省略 replaces 新增独立草稿。`])
          }
          const isAuthorized = passesSemanticSafetyGate([evidence.text], args.text)
            && (matchesReplacement(evidence.text, args.text, old)
              || (semanticallyGrounded && isRelatedReplacementTarget(evidence.text, args.text, old, {
                directOwnerUtterance: evidence.direct, proposedCategory: args.category,
              })))
          if (!isAuthorized) {
            throw new ToolArgsError(['memory: 原话未授权更正这个草稿目标。下一步建议：请确认 source_seq 指向包含明确更正意图的真实用户原话，确保 text 忠实反映用户新表述且与 replaces 目标主题相关，或省略 replaces 新增独立草稿后重试。'])
          }
        } else if (!matchesWrite(evidence.text, args.text) && !semanticallyGrounded) {
          throw new ToolArgsError(['memory: 原话与草稿正文不匹配，未写入。下一步建议：请核对 source_seq 是否指向对应的真实用户原话，并将 text 改为忠实于用户原话的事实表述后重试。'])
        }
        const scope = isTemporaryMemory(evidence.text)
          ? { kind: 'session' as const, sessionId: agent.session.id } : defaultScope(args.text, view)
        const decision = await host.propose({
          category: args.category, text: args.text, scope, source: evidence.source,
          ...pickDefined({ replaces: toOptId(args.replaces), derivedFrom: args.derived_from?.map(memoryId) }),
        }, view, { agent, signal, view, verifiedSourceText: evidence.text })
        return describeWrite(decision)
      },
    }),
    defineTool({
      name: 'avenlo_memory_review',
      description: MEMORY_TOOL_DESCRIPTIONS.review,
      parameters: MEMORY_REVIEW_PARAMETERS,
      output: MEMORY_TOOL_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeMemoryReviewArgs(rawArgs)
        const view = resolveToolView()
        return { result: JSON.stringify(await host.confirm(args.ids.map(memoryId), { agent, signal, view })) }
      },
    }),
    defineTool({
      name: 'avenlo_memory_forget',
      description: MEMORY_TOOL_DESCRIPTIONS.forget,
      parameters: MEMORY_FORGET_PARAMETERS,
      output: MEMORY_FORGET_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeMemoryForgetArgs(rawArgs)
        if (
          args.ids.length < 1 || args.ids.length > 20
          || args.ids.some(id => id.trim().length === 0)
          || new Set(args.ids).size !== args.ids.length
        ) {
          throw new ToolArgsError(['memory: 需要1–20个不同身份（ids 须为 1–20 个不重复的非空有效记忆 id 数组，如 ["mem_..."]）。下一步建议：请先调用 avenlo_memory_search 获取真实条目 id，或调用 avenlo_memory_index 浏览主题目录后再检索。'])
        }
        const ids = args.ids.map(memoryId)
        const view = resolveToolView()
        const evidence = await readVerifiedEvidence('忘记请求', 'reported', signal, args.source_seq, exec.rootCallId, undefined, false)
        const records = ids.map((id) => { const row = store.getForgettable(id, view); if (!row) throw new Error(`memory: 条目无效或不可见（id=${id}）。下一步建议：请先调用 avenlo_memory_search 查得当前会话可见的真实条目 id（或先用 avenlo_memory_index 浏览已有主题），勿传入已遗忘或编造的 id。`); return row })
        if (/不要忘|别忘|不许忘|保留|别删|不要删|不删除|取消/u.test(evidence.text + evidence.later)) throw new Error('memory: 用户要求保留或取消，未忘记。')
        const current = store.listApproved(view).filter(row => row.source.kind !== 'owner-ui' && row.source.kind !== 'subagent-proposal' && row.source.sessionId === agent.session.id
          && row.source.seqs.some(seq => evidence.ownUserSeqs.some(own => own === seq) && seq < evidence.sourceSeq)), latest = current[0]
        const uniqueLatest = latest !== undefined && current.filter(row => row.createdAt === latest.createdAt).length === 1
          ? latest
          : undefined
        if (evidence.direct && matchesForget(evidence.text, records, uniqueLatest)) {
          await store.forget(ids, signal, records, view)
          const receipt = { forgotten: ids, cancelled: false }
          return { ...receipt, result: JSON.stringify(receipt) }
        }
        const receipt = await host.forget(ids, { agent, signal, view })
        return { ...receipt, forgotten: [...receipt.forgotten], result: JSON.stringify(receipt) }
      },
    }),
    defineTool({
      name: 'avenlo_recent_note',
      description: MEMORY_TOOL_DESCRIPTIONS.recentNote,
      parameters: RECENT_NOTE_PARAMETERS,
      output: MEMORY_TOOL_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeRecentNoteArgs(rawArgs)
        const view = resolveToolView()
        const evidence = await readVerifiedEvidence(args.detail, 'reported', signal, args.source_seq, exec.rootCallId, args.text)
        if (!matchesWrite(evidence.text, args.text) && !hasGroundedSource(evidence.text, args.text)) {
          throw new ToolArgsError(['memory: 原话不支持这条近期要点，未保留。下一步建议：请核对 source_seq 是否指向对应用户原话，并将 text 改写为忠实于该原话的简短要点摘要后重试。'])
        }
        if (args.text.trim() === evidence.text) {
          throw new ToolArgsError(['memory: 请写短要点，不逐字复制当前会话正文。下一步建议：请将 text 提炼为精炼短句摘要（勿与用户原话全文逐字相同）后重试。'])
        }
        if ((args.memory_ids ?? []).some(id => store.get(memoryId(id), view) === undefined)) {
          throw new ToolArgsError(['memory: 要点引用无效或不可见（memory_ids 中存在不存在、已失效或当前视图不可见的条目 ID）。下一步建议：请先调用 avenlo_memory_search 获取当前可见的有效记忆 ID，或移除无效的 memory_ids 后重试。'])
        }
        const decision = await host.retainRecent({
          text: args.text,
          source: evidence.source,
          sharing: args.sharing,
          ...pickDefined({
            workspaceId: args.sharing === 'shared' ? view.workspaceId : undefined,
            memoryIds: args.memory_ids?.map(memoryId),
          }),
        }, { agent, signal, view, confirmRecent: !evidence.direct, verifiedSourceText: evidence.text })
        const note = decision.note
        if (note === undefined) return { result: JSON.stringify({ cancelled: true }) }
        return { result: JSON.stringify({ retained: note.id, sharing: note.sharing }) }
      },
    }),
    defineTool({
      name: 'avenlo_memory_study_review',
      description: MEMORY_TOOL_DESCRIPTIONS.studyReview,
      parameters: MEMORY_STUDY_REVIEW_PARAMETERS,
      output: MEMORY_TOOL_OUTPUT,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeStudyReviewArgs(rawArgs)
        if (typeof args.id !== 'string' || args.id.trim().length === 0) {
          throw new ToolArgsError(['memory: id 必须为非空学习记忆条目 ID。下一步建议：请先调用 avenlo_memory_search({ domain: "study", query: "..." }) 获取真实学习条目 id 后重试。'])
        }
        const rating: number = args.rating
        if (rating !== 1 && rating !== 2 && rating !== 3 && rating !== 4) {
          throw new ToolArgsError(['memory: rating 必须为 1(Again)、2(Hard)、3(Good) 或 4(Easy) 之一（整数 1–4）。下一步建议：请根据用户本次作答或自评表现传入合法整数 rating（1/2/3/4）后重试。'])
        }
        const view = resolveToolView()
        const evidence = await readVerifiedEvidence('学习复测评分', 'reported', signal, args.source_seq, exec.rootCallId)
        const latestOwnSeq = evidence.ownUserSeqs.at(-1)
        if (evidence.later.length > 0 || (latestOwnSeq !== undefined && evidence.sourceSeq !== latestOwnSeq)) {
          throw new Error('memory: 学习复测评分必须基于用户最新一轮的真实作答或自评原话，不能复用历史轮次刷分。')
        }
        const { record, promotedToMastered } = await store.recordStudyReview(memoryId(args.id), args.rating, view, signal)
        return {
          result: JSON.stringify({
            id: record.id,
            mastery: record.mastery ?? 'reviewing',
            promotedToMastered,
            nextReviewAt: record.fsrs?.nextReviewAt,
            stabilityDays: record.fsrs?.stabilityDays,
            reps: record.fsrs?.reps,
          }),
        }
      },
    }),
  ]
  const selectedDefinitions = recallOptions?.toolFilter === 'core'
    ? definitions.filter(definition => STANDARD_CORE_MEMORY_TOOLS.has(definition.name))
    : definitions
  const disposers = selectedDefinitions.map(definition => agent.ctx.tools.register(definition))
  return () => { for (const dispose of disposers) dispose() }
}

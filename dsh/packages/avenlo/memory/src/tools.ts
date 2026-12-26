/** 模型工具只操作所属 Session 的真实来源；批准结果由 Host 问答接收。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types'
import { memoryId } from './durable.ts'
import { validateToolQuotedEvidence } from './decision-decoder.ts'
import { assertSafeWorkspaceMetadataPaths } from './code-grounding.ts'
import type { MemoryStore } from './store.ts'
import type { MemoryHost } from './approval.ts'
import { pickDefined } from './internal-helpers.ts'
import type { MemoryDomain, MemoryId, MemoryMastery, MemoryProposal, MemoryRecallStrategy, MemoryRecord, MemoryScope, MemorySource, MemoryWriteResult } from './types.ts'
import { MEMORY_DOMAINS, MEMORY_KINDS, MEMORY_MASTERIES } from './types.ts'
import { buildConflictGroupId, resolveMemoryConflict } from './memory-governance.ts'
import { evaluateMemoryAdmission } from './memory-admission.ts'
import { extractDeterministicSlotKey, extractEntityKeys, normalizeFactSlotKey } from './fsrs.ts'
import { rerankRecallCandidates } from './llm-index.ts'
import { inferMemoryMetadata, PROMISE_DEFAULT_TTL_MS } from './confirmation-policy.ts'
import { canonicalFact, defaultScope, includesPlan, isExplicitPromiseText, isTemporaryMemory, needsSensitiveConfirmation, refuseSecrets, sameFact, visible } from './evolution.ts'
import { hasSameLanguageZeroOverlap, isKnowledgeBaseDuplicateText, isRelatedReplacementTarget, matchesWrite, matchesForget, matchesMerge, matchesReplacement, passesSemanticSafetyGate, refuseDeniedWrite } from './authority.ts'
import { memoryView } from './workspace.ts'
import { createLiveMemoryToolControl, isAgentInReadOnlyPlanMode } from './subagent-bridge.ts'
import { isOwnerSource, isSkydiveContinuation } from './sources.ts'
import {
  companionRoutingHintForMemoryText, normalizeMemoryDraftArgs, normalizeMemoryForgetArgs, normalizeMemoryIndexArgs,
  normalizeMemoryReviewArgs, normalizeMemorySearchArgs, normalizeMemoryWriteArgs, normalizeRecentNoteArgs, normalizeStudyReviewArgs,
} from './tools-arg-aliases.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Internal voice delegation handoff issued by `avenlo-voice`. */
    'avenlo-voice': { kind: 'avenlo-voice'; skydive?: true }
    /** Read-only legacy voice handoff marker kept for pre-rename session logs. */
    'dsh-livevoice': { kind: 'dsh-livevoice' }
    /** Final ASR text issued by the live voice owner; internal handoffs use `avenlo-voice`. */
    'user-voice': { kind: 'user'; form: 'voice-final'; skydive?: true; callToken: string; transcriptId: string }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host 侧只读实时语音通话存在状态与本轮真 ASR 定稿核验服务。 */
    avenloVoicePresence: {
      /**
       * 查询当前是否存在活跃实时通话。
       * @param sessionId - 可选根会话标识；省略时检查任意会话。
       * @returns 存在匹配活跃通话时返回 `true`。
       */
      hasActiveCall(sessionId?: string): boolean
      /**
       * 查询当前活跃实时通话数量。
       * @returns 活跃通话总数。
       */
      activeCallCount(): number
      /**
       * 核验指定会话与委托消息 ID 是否绑定了同轮真实未改写的阿里云 ASR `final` 定稿原文。
       * @param sessionId - 根会话标识。
       * @param messageId - 待核验的委托消息标识。
       * @returns 核实通过时返回非空真 ASR 原文；未核实或通话已关闭时返回 `undefined`。
       */
      verifiedAsrTextForMessage?(sessionId: string, messageId: string): string | undefined
      currentSkydiveInstruction?(sessionId: string, messageId: string): string | undefined
    }
    /** Host 侧只读已核验桌宠输入来源服务（绑定 sessionId + messageId + requestId，纯内存零落盘）。 */
    avenloPetPresence: {
      /**
       * 核验指定会话与桌宠消息 ID 是否绑定了同会话真实未改写的桌宠输入原文。
       * @param sessionId - 根会话标识。
       * @param messageId - 待核验的桌宠消息标识。
       * @returns 核实通过时返回非空真输入原文；未核实或已失效时返回 `undefined`。
       */
      verifiedPetTextForMessage?(sessionId: string, messageId: string): string | undefined
      /**
       * 核验指定会话与消息 ID（及可选请求 ID）是否对应 Host 入队的真实桌宠消息。
       * @param sessionId - 根会话标识。
       * @param messageId - 待核验的桌宠消息标识。
       * @param requestId - 可选的桌宠请求标识。
       * @returns 核实通过时返回 `true`。
       */
      isVerifiedPetMessage?(sessionId: string, messageId: string, requestId?: string): boolean
    }
  }
}

/** `standard` 预设静态冻结注册的 3 个核心长期记忆工具（`chat` 预设注册全部 10 个）。 */
export const STANDARD_CORE_MEMORY_TOOLS: ReadonlySet<string> = new Set([
  'avenlo_memory_search',
  'avenlo_memory_remember',
  'avenlo_memory_correct',
])

const STR = { type: 'string' } as const
const REQ_STR = { type: 'string', required: true } as const
const STR_ARR = { type: 'array', items: STR } as const
const CAT_OUT = { type: 'string', required: true, enum: ['user_fact', 'ai_background', 'shared_experience'] } as const
const CAT_PARAM = { type: 'string', required: true, enum: ['user_fact', 'ai_background', 'shared_experience'], description: '记忆分类：user_fact（用户真实事实/偏好/约束，不可与 nature=fictional 搭配）、ai_background（助手角色/能力背景）、shared_experience（共同经历与协作经验）。' } as const
const NATURE_PARAM = { type: 'string', required: true, enum: ['reported', 'observed', 'fictional'], description: '来源性质：reported（用户口述事实/偏好）、observed（带会话事件依据的观察）、fictional（角色/模拟设定，禁止与 category=user_fact 搭配）。' } as const
const SEQ_PARAM = { type: 'integer', description: '通常省略，默认自动绑定本轮最新用户输入；仅在明确回指历史消息时填写该真实用户消息的 seq。' } as const
const toOptId = (id?: string): MemoryId | undefined => (id === undefined ? undefined : memoryId(id))

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { result: REQ_STR } },
  render: (_args: object, value: { result: string }) => [{ type: 'text' as const, text: value.result }],
} as const

// Adapted from Mneme d9947ec tools.js:178–194, 251–273 and 445–451. The render text stays stable.
const writeOutput = {
  ...output,
  schema: { ...output.schema, properties: { ...output.schema.properties,
    state: { type: 'string', enum: ['active', 'draft', 'cancelled'], required: true },
    id: STR, duplicate: { type: 'boolean' },
  } },
} as const
const searchOutput = {
  ...output,
  schema: { ...output.schema, properties: { ...output.schema.properties,
    mode: { type: 'string', enum: ['hybrid', 'hybrid-partial', 'keyword'], required: true },
    reason: STR,
    records: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
      id: REQ_STR, category: CAT_OUT, text: REQ_STR, useCount: { type: 'integer', required: true }, lastUsedAt: REQ_STR,
    } } },
  } },
} as const
const indexOutput = {
  ...output,
  schema: { ...output.schema, properties: { ...output.schema.properties,
    activeCount: { type: 'integer', required: true }, bucketCount: { type: 'integer', required: true },
    buckets: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
      bucket: REQ_STR, domain: { type: 'string', enum: ['daily', 'project', 'study'], required: true },
      count: { type: 'integer', required: true }, coreCount: { type: 'integer', required: true }, hint: REQ_STR,
    } } },
  } },
} as const
const forgetOutput = {
  ...output,
  schema: { ...output.schema, properties: { ...output.schema.properties,
    forgotten: { type: 'array', items: STR, required: true }, cancelled: { type: 'boolean', required: true },
  } },
} as const

function describeWrite(outcome: MemoryWriteResult | { cancelled: true }, routingHint?: string) {
  const attachHint = routingHint !== undefined && !('cancelled' in outcome)
  const result = JSON.stringify(attachHint ? { ...outcome, routingHint } : outcome)
  if ('cancelled' in outcome) return { result, state: 'cancelled' as const }
  return { result, state: outcome.state, ...pickDefined({ id: (outcome.record ?? outcome.draft)?.id, duplicate: outcome.duplicate }) }
}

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
    throw new Error('memory: user_fact 不能标记为 fictional（角色/模拟设定请使用 ai_background，真实用户事实请使用 reported 或 observed）。')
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

function precedingAssistantDiagnosticText(events: readonly SessionEvent[], inputSeq: number): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev === undefined || ev.seq >= inputSeq) continue
    if (ev.type === 'user/message') break
    if (ev.type === 'assistant/message') {
      const joined = ev.data.message.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map(block => block.text)
        .join('\n')
        .trim()
        .slice(0, 360)
      if (joined.length === 0) return undefined
      try {
        refuseSecrets(joined)
        return joined
      } catch {
        return undefined
      }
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
    ? precedingAssistantDiagnosticText(events, input.seq)
    : undefined
  return { source: { sessionId: agent.session.id, seqs: [input.seq], detail, nature }, sourceSeq: input.seq, text, later, direct,
    ownUserSeqs: inputs.map(event => event.seq), ...pickDefined({ diagnosticAnchor }) }
}

const CONFLICT_POLARITY_RE = new RegExp([
  String.raw`(?:不(?:喜欢|用|要|喝|吃|住|再|去|支持)|讨厌|忌口|过敏|禁用|禁止|严禁|避免|戒掉|改为|改用|换成|不再|`,
  String.raw`never|hate|avoid|forbid|no\s+longer|allergic|don't|instead\s+of)`,
].join(''), 'iu')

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
  const rowEnts = extractEntityKeys({
    text: row.text, ...pickDefined({ topic: row.topic, tags: row.tags, globs: row.globs, slotKey: rowSlot }),
  })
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
      description: '零模型消耗浏览当前会话可见长期记忆的第三层结构化主题目录（按 domain/topic 聚合的桶列表、条数与关键词提示）及高层健康计数，便于在发起定向 avenlo_memory_search 检索前先了解长期记忆已覆盖的主题。',
      parameters: {
        domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选业务域过滤：daily / project / study。' },
      },
      output: indexOutput,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        const args = normalizeMemoryIndexArgs(rawArgs)
        await store.syncIfStaleOnDisk({ readOnly: true }).catch(() => false)
        signal.throwIfAborted()
        const view = store.applySessionPolicyToView(memoryView(agent.ctx, agent.session.id))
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
      description: '召回长期记忆与检索模式。提及“还记得”/既往约定/偏好且 <recent_memory>/<core_memory> 未覆盖时先查勿猜。边界：查用户上传文档/手册改用 avenlo_kb_search；查本地工作区代码改用 grep/read；查历史对话原文改用 session_search；查搭子日常/日记/口头约定改用 avenlo_companion_life；查个人定时提醒待办改用 avenlo_companion_todo。',
      parameters: {
        query: { type: 'string', required: true, description: '检索关键词或自然语言问题（中英文均可，优先含核心实体、项目名或偏好词）。' },
        category: { type: 'string', enum: ['user_fact', 'ai_background', 'shared_experience'], description: '可选分类过滤：user_fact（用户真实事实/偏好）、ai_background（助手设定/背景）、shared_experience（共同经历）。' },
        domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选业务域过滤：daily（日常偏好与约束）、project（项目规范/决策/避坑）、study（学习错题与薄弱点）。' },
        topic: { type: 'string', description: '可选学科或模块主题子串过滤（不确定时可先用 avenlo_memory_index 浏览桶目录）。' },
        cross_workspace: { type: 'boolean', description: '是否附带只读跨工作区参考命中（默认 false；workspace 透镜下忽略）。' },
        limit: { type: 'integer', description: '最多返回条数（1–20 整数，默认 5）。' },
      }, output: searchOutput,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        const args = normalizeMemorySearchArgs(rawArgs)
        const readOnly = isAgentInReadOnlyPlanMode(agent.ctx, agent)
        const view = store.applySessionPolicyToView(memoryView(agent.ctx, agent.session.id))
        const requestedLimit = args.limit ?? 5
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 20) {
          throw new Error('memory: limit 必须为 1 到 20 之间的整数。')
        }
        if (view.lens === 'incognito') {
          return {
            mode: 'keyword' as const, records: [],
            result: JSON.stringify({ records: [], recallMode: store.recallMode(), note: '当前会话已开启无痕模式，本会话不召回历史记忆。' }),
          }
        }
        const recallStrategy = recallOptions?.getRecallStrategy?.() ?? 'lexical'
        const topicFilter = typeof args.topic === 'string' && args.topic.trim().length > 0
          ? args.topic.trim().toLocaleLowerCase()
          : undefined
        const needsRerankPool = recallStrategy !== 'lexical'
        const fetchLimit = needsRerankPool ? Math.min(20, Math.max(requestedLimit * 3, 12)) : requestedLimit
        const outcome = await store.recallDetailed(
          args.query, view, args.category, fetchLimit, signal,
          { readOnly: readOnly || needsRerankPool, ...pickDefined({ domain: args.domain, topic: topicFilter }) },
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
        const displayRecords = filteredRecords.map((record) => {
          if (!store.isRecordCodeDrifted(record, dirMtimeMemo)) return record
          const text = record.text.startsWith('[CODE_DRIFTED] ') ? record.text : `[CODE_DRIFTED] ${record.text}`
          return { ...record, text }
        })
        recallOptions?.onSearchExecuted?.({
          sessionId: agent.session.id, query: args.query, hitCount: displayRecords.length, readOnly,
          recordIds: displayRecords.map(r => r.id), ...pickDefined({ domain: args.domain }),
        })
        const crossWorkspaceSuppressed = args.cross_workspace === true && view.lens === 'workspace'
        const crossWorkspaceReferences = args.cross_workspace === true && !crossWorkspaceSuppressed
          ? store.recallCrossWorkspace(args.query, view, Math.min(requestedLimit, 5)).map(({ record, sourceWorkspaceId }) => ({
            id: record.id, workspaceId: sourceWorkspaceId, category: record.category, domain: record.domain ?? 'project',
            text: `[OTHER_WORKSPACE_REFERENCE: NON-BINDING | workspace:${sourceWorkspaceId}] ${record.text}`,
          }))
          : undefined
        const recall = { mode: outcome.mode, ...pickDefined({ reason: outcome.reason }) }
        const note = crossWorkspaceSuppressed
          ? '当前会话记忆透镜限定为 workspace，已忽略 cross_workspace 跨工作区检索请求。'
          : undefined
        return {
          ...recall,
          result: JSON.stringify({ ...recall, records: displayRecords, ...pickDefined({ crossWorkspaceReferences, note }) }),
          records: displayRecords.map(({ id, category, text, useCount, lastUsedAt }) => ({ id, category, text, useCount, lastUsedAt })),
        }
      },
    }),
    ...(['remember', 'correct'] as const).map(operation => defineTool({
      name: operation === 'remember' ? 'avenlo_memory_remember' : 'avenlo_memory_correct',
      description: operation === 'remember'
        ? '按用户原话记录长期偏好、协作反馈、项目约定/决策或已验证坑点（默认 global；项目限定用 workspace；临时近况用 session）。勿记一次性任务指令、普通问答、未确认推测或虚构/搭子模拟内容；严禁用于修改搭子名字/对用户的称呼/长期语气风格（改用 avenlo_companion_profile_set）、本轮临时语气姿态（改用 avenlo_companion_posture）或个人定时提醒待办（改用 avenlo_companion_todo）。若与既有记忆冲突，先用 avenlo_memory_search 查旧 id 并改用 avenlo_memory_correct 替换。例：{"category":"user_fact","text":"本项目统一用 pnpm 禁止 npm","detail":"用户明确约定","nature":"reported","scope":"workspace","kind":"convention"}'
        : '更正已有记忆：以用户最新原话为准，先用 avenlo_memory_search 查得可见条目 id 传入 replaces 停用旧值并保留历史。勿写入一次性任务指令、普通问答、未确认推测或虚构/搭子模拟内容；严禁用于修改搭子名字/对用户的称呼/长期语气风格（改用 avenlo_companion_profile_set）、本轮临时语气姿态（改用 avenlo_companion_posture）或个人定时提醒待办（改用 avenlo_companion_todo）。例：{"category":"user_fact","text":"本项目改用 Rust 重写后端","detail":"用户明确更正技术栈","nature":"reported","scope":"workspace","replaces":"<search返回的旧id>"}',
      parameters: {
        category: CAT_PARAM,
        text: { type: 'string', required: true, description: '由用户原话支持的正文，最多4096字节。' },
        detail: { type: 'string', required: true, description: '会随正文保留的来源说明，不是授权证明；敏感内容须确认，凭据拒绝保存。' },
        nature: NATURE_PARAM,
        scope: { type: 'string', enum: ['global', 'workspace', 'session'], description: '可选范围，身份由当前会话解析；扩大范围需要确认。' },
        expires_at: { type: 'string', examples: ['2026-12-31T00:00:00Z', '2026-12-31T23:59:59+08:00'], description: '可选到期时间，支持 ISO-8601 UTC（如 2026-12-31T00:00:00Z）或带时区偏移格式（如 2026-12-31T23:59:59+08:00，自动归一化为 UTC）。' },
        replaces: {
          type: 'string',
          ...(operation === 'correct' ? { required: true as const } : {}),
          description: operation === 'correct'
            ? '更正目标条目 id（avenlo_memory_correct 必填，先通过 avenlo_memory_search 获取）。'
            : '可选更正目标条目 id；若要替换旧值更推荐直接用 avenlo_memory_correct。',
        },
        ...(operation === 'remember'
          ? { merge: { type: 'array' as const, items: STR, description: '明确要合并的至少两个当前可见身份，不能同时给 replaces。' } }
          : {}),
        derived_from: STR_ARR,
        source_seq: SEQ_PARAM,
        domain: { type: 'string', enum: [...MEMORY_DOMAINS], description: '可选业务域：daily / project / study。' },
        kind: { type: 'string', enum: [...MEMORY_KINDS], description: '可选结构化子类型（如 feedback / decision / convention / pitfall / mistake / template）。' },
        topic: { type: 'string', examples: ['认证模块'], description: '可选学科或模块主题标签（如 高数与微积分 / 认证模块）。' },
        mastery: { type: 'string', enum: [...MEMORY_MASTERIES], description: '可选掌握或解决态（active / weak / reviewing / mastered / resolved；注意 study 学习域防过拟合，工具写入 mastered 时会自动降级为 reviewing，须经间隔复测晋升）。' },
        tags: { type: 'array', items: STR, description: '可选检索别名或关键词标签（最多 16 项）。' },
        globs: { type: 'array', items: STR, examples: [['src/auth/**']], description: '可选关联文件路径 glob（最多 16 项）。' },
        artifact_ref: { type: 'string', description: '可选关联文档/图谱/文件指针。' },
        quote: { type: 'string', description: '可选逐字原文摘录；若提供，必须严格为当前用户原话的逐字子串。' },
        evidence: { type: 'string', description: '可选源文本引证片段；若提供，将与 quote 共同校验证据逐字一致性。' },
        evolution_intent: {
          type: 'string',
          enum: ['change', 'correct'],
          description: '可选演化意图：change（事实状态变迁，默认）或 correct（纠正错误记忆并清理旧情景引用，avenlo_memory_correct 默认）。',
        },
      }, output: writeOutput,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeMemoryWriteArgs(rawArgs, operation)
        assertNotFictionalOrKbDuplicate(args.category, args.nature, args.text, args.detail)
        const evidence = await readVerifiedEvidence(args.detail, args.nature, signal, args.source_seq, exec.rootCallId, args.text)
        const view = memoryView(agent.ctx, agent.session.id)
        assertSafeWorkspaceMetadataPaths(
          pickDefined({ globs: args.globs, artifactRef: args.artifact_ref }),
          store.resolveWorkspaceRoot(view.workspaceId),
        )
        if (operation === 'correct' && (args.replaces === undefined || args.replaces.trim().length === 0)) {
          throw new Error('memory: correct requires replaces；下一步建议：请先调用 avenlo_memory_search 检索已有记忆获取真实条目 id，再将其填入 replaces 后重试 avenlo_memory_correct。')
        }
        const old = args.replaces === undefined ? undefined : store.get(memoryId(args.replaces), view)
        if (args.replaces !== undefined && old === undefined) {
          throw new Error('memory: 更正目标无效或不可见。下一步建议：请先调用 avenlo_memory_search 查得当前有效的真实条目 id，再将其填入 replaces 后重试。')
        }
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
          // 省略 scope 且命中同槽旧卡时默认继承旧卡作用域（避免无故从 session/workspace 静默升为 global 触发拦截）。
          const matchedSlotCard = old ?? (
            args.merge === undefined
              ? store.listApproved(view).find(row => row.category === args.category && sameFact(args.text, row))
              : undefined
          )
          scope = matchedSlotCard !== undefined && visible(matchedSlotCard.scope, view) && args.expires_at === undefined
            ? matchedSlotCard.scope
            : defaultScope(evidence.text, view, args.expires_at)
        } else if (old !== undefined && args.scope === old.scope.kind && visible(old.scope, view)) {
          scope = old.scope
        } else if (args.scope === 'workspace') {
          if (view.workspaceId === undefined) throw new Error('memory: 官方工作区未就绪或当前会话未加入工作区。下一步建议：请将 scope 改为 session 或 global，或省略 scope 由系统自动判定后重试。')
          scope = { kind: 'workspace', workspaceId: view.workspaceId }
        } else {
          scope = args.scope === 'global' ? { kind: 'global' } : { kind: 'session', sessionId: view.sessionId }
        }
        const isPromise = isExplicitPromiseText(args.text) || isExplicitPromiseText(evidence.text)
        if (args.expires_at !== undefined && scope.kind !== 'session' && !isPromise) {
          throw new Error('memory: 带到期时间的临时记忆不能扩大到其他会话。下一步建议：请将 scope 设为 session（或省略 scope），若需跨会话保留请移除 expires_at 后重试。')
        }
        if (isTemporaryMemory(evidence.text) && scope.kind === 'workspace') throw new Error('memory: 用户近况不能扩大到工作区范围。下一步建议：请将 scope 设为 session（或省略 scope）后重试。')
        const effectiveExpiresAt = args.expires_at ?? (
          isPromise && (scope.kind === 'global' || scope.kind === 'workspace')
            ? new Date(Date.now() + PROMISE_DEFAULT_TTL_MS).toISOString()
            : undefined
        )
        const prelimMeta = inferMemoryMetadata({
          text: args.text,
          category: args.category,
          scopeKind: scope.kind,
          detail: args.detail,
          ...pickDefined({ domain: args.domain, kind: args.kind, topic: args.topic }),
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
        const admission = evaluateMemoryAdmission(
          {
            text: args.text, category: args.category, domain: inferredMeta.domain, kind: inferredMeta.kind,
            scope, source: evidence.source, trustTier, evidence: { direct: evidence.direct },
            ...pickDefined({ topic: inferredMeta.topic, tags: args.tags, replaces: replacesId, merge: mergeIds }),
          },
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
        const candEnts = new Set(extractEntityKeys({
          text: args.text, ...pickDefined({ topic: inferredMeta.topic, tags: args.tags, globs: args.globs, slotKey: candSlot }),
        }))
        const candidateConflictPeer = old === undefined && mergeIds === undefined && replacesId === undefined
          ? activeSnapshot.find((row) => {
            if (row.category !== args.category) return false
            if (!hasConflictOverlap(args.text, candCanon, inferredMeta.domain, candSlot, candFactSlot, candEnts, candPol, row)) return false
            const arb = resolveMemoryConflict(
              {
                text: args.text, scope, source: evidence.source, trustTier, createdAt: nowIso,
                domain: inferredMeta.domain, kind: inferredMeta.kind,
                ...pickDefined({ slotKey: candSlot ?? candFactSlot, topic: inferredMeta.topic }),
              },
              row, { ownerConfirmed: evidence.direct },
            )
            return arb.decision === 'flag_ambiguous_conflict'
              || (arb.decision === 'authority_override' && arb.evolutionPrimitive !== 'correct')
          })
          : undefined
        const conflictGroupId = candidateConflictPeer !== undefined
          ? (candidateConflictPeer.conflictGroupId ?? buildConflictGroupId(candidateConflictPeer.id, memoryId(`tool:${args.category}`)))
          : undefined
        const evolutionIntent = operation === 'correct'
          ? (args.evolution_intent ?? 'correct')
          : (args.evolution_intent ?? (replacesId !== undefined || mergeIds !== undefined ? 'change' : undefined))
        const proposal: MemoryProposal = {
          category: args.category, text: args.text, source: evidence.source, scope,
          domain: inferredMeta.domain, kind: inferredMeta.kind, mastery: inferredMeta.mastery, facets: inferredMeta.facets,
          trustTier,
          tier: admission.tier,
          reusableKind: admission.reusableKind,
          valueScore: admission.score,
          ...pickDefined({
            topic: inferredMeta.topic, contextCondition: inferredMeta.contextCondition,
            tags: args.tags, globs: args.globs, artifactRef: args.artifact_ref, expiresAt: effectiveExpiresAt,
            replaces: replacesId, merge: mergeIds, derivedFrom: args.derived_from?.map(memoryId),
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
          || (old !== undefined && needsSensitiveConfirmation(old.text, old.source.detail))
          || tempToGlobalEscalation
          || scopeUpgradeToGlobal
          || zeroOverlapParaphrase
        const result = await host.write(proposal, view, { agent, signal, view, verifiedSourceText: evidence.text }, confirmation)
        const described = describeWrite(result, operation === 'remember' ? companionRoutingHintForMemoryText(args.text) : undefined)
        return masteryDowngraded
          ? { ...described, result: `${described.result}（提示：study 域不可跳过间隔复测直接标为 mastered，已按规则记录为 reviewing。）` }
          : described
      },
    })),
    defineTool({
      name: 'avenlo_memory_draft',
      description: '可选的谨慎草稿，尚不生效；默认保存应使用 avenlo_memory_remember 或 avenlo_memory_correct。敏感正文或来源说明须先取得保留许可，许可不代表批准生效。真实事件、用户表述与角色设定必须标明。更正用 replaces，派生保留 derived_from。',
      parameters: {
        category: CAT_PARAM,
        text: { type: 'string', required: true, description: '候选正文，UTF-8 最多 4096 字节。' },
        detail: { type: 'string', required: true, description: '会与候选一起保留的来源说明，同正文适用敏感确认与凭据拒绝。' },
        nature: { ...NATURE_PARAM, description: '表述、带事件引用的观察，或角色/模拟设定；批准不证明真实性。' },
        replaces: { type: 'string', description: '被更正的已生效条目身份。' },
        derived_from: { ...STR_ARR, description: '本条依赖的已生效条目。' },
        source_seq: SEQ_PARAM,
      }, output: writeOutput,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeMemoryDraftArgs(rawArgs)
        assertNotFictionalOrKbDuplicate(args.category, args.nature, args.text, args.detail)
        const evidence = await readVerifiedEvidence(args.detail, args.nature, signal, args.source_seq, exec.rootCallId, args.text)
        const view = memoryView(agent.ctx, agent.session.id)
        const semanticallyGrounded = hasGroundedSource(evidence.text, args.text)
        if (args.replaces !== undefined) {
          const old = store.get(memoryId(args.replaces), view)
          if (old === undefined) {
            throw new Error('memory: 未找到目标记忆，请先调用 avenlo_memory_search 核对 ID。')
          }
          if (old.category !== args.category) {
            throw new Error('memory: 跨分类更正被拒绝，请保持 category 一致。')
          }
          const isAuthorized = passesSemanticSafetyGate([evidence.text], args.text)
            && (matchesReplacement(evidence.text, args.text, old)
              || (semanticallyGrounded && isRelatedReplacementTarget(evidence.text, args.text, old, {
                directOwnerUtterance: evidence.direct, proposedCategory: args.category,
              })))
          if (!isAuthorized) {
            throw new Error('memory: 原话未授权更正这个草稿目标。')
          }
        } else if (!matchesWrite(evidence.text, args.text) && !semanticallyGrounded) throw new Error('memory: 原话与草稿正文不匹配，未写入。')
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
      description: '向用户展示一条或一批草稿并等待其批准/拒绝。一次回答可以处理多条；模型不能自报用户已经批准。',
      parameters: { ids: { type: 'array', required: true, items: STR, description: '本次展示的 1–8 个草稿身份。' } }, output,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeMemoryReviewArgs(rawArgs)
        const view = memoryView(agent.ctx, agent.session.id)
        return { result: JSON.stringify(await host.confirm(args.ids.map(memoryId), { agent, signal, view })) }
      },
    }),
    defineTool({
      name: 'avenlo_memory_forget',
      description: '忘记指定事实及历史、派生与同源近窗。匹配本轮用户明确要求时直接执行；其他情况询问，取消不删除。原对话和远端副本不在删除范围。',
      parameters: { ids: { type: 'array', required: true, items: STR, description: '本次忘记的 1–20 个条目身份。' }, source_seq: SEQ_PARAM }, output: forgetOutput,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeMemoryForgetArgs(rawArgs)
        const evidence = await readVerifiedEvidence('忘记请求', 'reported', signal, args.source_seq, exec.rootCallId, undefined, false)
        const view = memoryView(agent.ctx, agent.session.id), ids = args.ids.map(memoryId)
        if (ids.length < 1 || ids.length > 20 || new Set(ids).size !== ids.length) throw new Error('memory: 需要1–20个不同身份（ids 须为 1–20 个不重复的有效记忆 id）。下一步建议：请先调用 avenlo_memory_search 获取真实条目 id，或调用 avenlo_memory_index 浏览主题目录后再检索。')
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
      description: '保留一条已发生事件的短要点，不复制整段当前正文，不当作已批准长期事实。当前来源仍在正文时对本会话去重，压缩后可再加载。明确选择是否跨会话分享。',
      parameters: {
        text: REQ_STR,
        detail: { type: 'string', required: true, description: '会随要点保留的来源说明，关联当前 Session 真实输入；敏感说明需确认，凭据拒绝。' },
        sharing: { type: 'string', required: true, enum: ['session', 'shared'] },
        memory_ids: { ...STR_ARR, description: '如依赖已批准记忆，必须列出身份，以便删除/更正传播。' },
        source_seq: SEQ_PARAM,
      }, output,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeRecentNoteArgs(rawArgs)
        const evidence = await readVerifiedEvidence(args.detail, 'reported', signal, args.source_seq, exec.rootCallId, args.text)
        if (!matchesWrite(evidence.text, args.text) && !hasGroundedSource(evidence.text, args.text)) {
          throw new Error('memory: 原话不支持这条近期要点，未保留。')
        }
        if (args.text.trim() === evidence.text) throw new Error('memory: 请写短要点，不逐字复制当前会话正文。')
        const view = memoryView(agent.ctx, agent.session.id)
        if ((args.memory_ids ?? []).some(id => store.get(memoryId(id), view) === undefined)) throw new Error('memory: 要点引用无效或不可见。')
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
      description: '在用户完成一次真实学习回忆/作答后推进学习域条目的 FSRS-6 间隔复习状态（1=Again 忘光/答错, 2=Hard 吃力答对, 3=Good 正常答对, 4=Easy 秒答）。仅允许对当前可见的学习域（domain=study）活跃条目调用，严禁伪造复测或对非学习记忆调用。',
      parameters: {
        id: { type: 'string', required: true, description: '要推进复习状态的学习域记忆条目 id（先通过 avenlo_memory_search 或 <study_review_due> 获取）。' },
        rating: { type: 'integer', required: true, enum: [1, 2, 3, 4], examples: [3], description: 'FSRS-6 回忆评分：1=Again, 2=Hard, 3=Good, 4=Easy。' },
        source_seq: SEQ_PARAM,
      },
      output,
      async execute(rawArgs, exec) {
        const signal = control(exec.agent, exec.signal)
        assertWritableInPlanMode()
        const args = normalizeStudyReviewArgs(rawArgs)
        const rating: number = args.rating
        if (rating !== 1 && rating !== 2 && rating !== 3 && rating !== 4) {
          throw new Error('memory: rating 必须为 1(Again)、2(Hard)、3(Good) 或 4(Easy)。')
        }
        const evidence = await readVerifiedEvidence('学习复测评分', 'reported', signal, args.source_seq, exec.rootCallId)
        const latestOwnSeq = evidence.ownUserSeqs.at(-1)
        if (evidence.later.length > 0 || (latestOwnSeq !== undefined && evidence.sourceSeq !== latestOwnSeq)) {
          throw new Error('memory: 学习复测评分必须基于用户最新一轮的真实作答或自评原话，不能复用历史轮次刷分。')
        }
        const view = memoryView(agent.ctx, agent.session.id)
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

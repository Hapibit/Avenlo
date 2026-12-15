/** 官方 Remote 适配器；复用原 Host 实例，不另外打开存储或调用模型。 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ConfigureCall, LlmCallControls, LlmResolvedModelInfo, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { MemoryStore } from './store.ts'
import type { MemoryHost } from './approval.ts'
import type { MemoryCardEditDiff, MemoryCardScanReport, MemoryDecision, MemoryDomain, MemoryDraft, MemoryDreamHygieneResult, MemoryHealthReport, MemoryId, MemoryKind, MemoryMastery, MemoryOverview, MemoryRecallStrategy, MemoryScope, MemoryView, MemoryCategory, MemoryWriteResult, MemoryRevertResult, MemoryProposal, MemoryRecord, MemoryOwnerFilter, MemoryOwnerCommand, MemoryOwnerPlan, MemoryOwnerResult, MemoryOwnerQuery, MemoryLedgerReport, MemoryConsolidateTrigger, MemoryConsolidateResult, MemoryPetDigestItem, SessionMemoryLens, SessionMemoryPolicy } from './types.ts'
import { enrichMemoryCardsWithModel } from './llm-index.ts'
import { memoryView } from './workspace.ts'
import { isLiveNonSubagentRoot } from './subagent-bridge.ts'
import { inferMemoryMetadata, PROMISE_DEFAULT_TTL_MS } from './confirmation-policy.ts'
import { needsSensitiveConfirmation, defaultScope, defaultScopeKind, isExplicitPromiseText, isTemporaryMemory, refuseSecrets } from './evolution.ts'
import { classifyToolCollaborationCue, isPetEphemeralSession } from './cues.ts'
import { denialTargetsCandidate, hasSameLanguageZeroOverlap, matchesMultiTurnWrite, passesSemanticSafetyGate, refuseDeniedWrite } from './authority.ts'
import { memoryId } from './durable.ts'
import type { MemoryPreference, MemoryPreferenceUpdate } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { avenloMemoryUi: MemoryUiRemote }
}

/** 后台记忆整理流式回退的最大字符数硬顶，阻断失控长输出占用内存。 */
export const MAX_BACKGROUND_REVIEW_CHARS = 4_096
/** 后台记忆整理流式回退的单次超时上限（毫秒）。 */
export const BACKGROUND_REVIEW_TIMEOUT_MS = 30_000
/** 巩固 prompt 最大字符上限，确保低于 tryGenerateEphemeral 的 8000 字符门限。 */
const MAX_CONSOLIDATE_PROMPT_CHARS = 7_600

const pickLowReasoningEffort: ConfigureCall = (
  controls: Readonly<LlmCallControls>,
  modelInfo: Readonly<LlmResolvedModelInfo>,
): LlmCallControls => {
  const efforts = modelInfo.reasoning?.efforts
  if (efforts === undefined || efforts.length === 0) return { ...controls }
  const ids = efforts
    .map(item => item.id)
    .filter((id): id is ReasoningEffortId => typeof id === 'string' && id.length > 0)
  for (const preferred of ['off', 'none', 'minimal', 'low']) {
    const match = ids.find(id => String(id) === preferred)
    if (match !== undefined) {
      return { ...controls, reasoningEffort: match }
    }
  }
  const first = ids[0]
  return first === undefined ? { ...controls } : { ...controls, reasoningEffort: first }
}

/** 后台生成不写 Session：优先官方临时调用，路由不支持时用同一 provider/model 有界流式生成。 */
async function backgroundTextInternal(
  ctx: Context,
  agent: Agent,
  prompt: string,
  signal: AbortSignal,
  softStreamFailure: boolean,
): Promise<string | undefined> {
  const ephemeral = await agent.tryGenerateEphemeral({
    prompt,
    includeSystemContext: false,
    maxOutputTokens: 1024,
    preferLowReasoning: true,
    signal,
  })
  if (ephemeral.kind === 'text') {
    if (ephemeral.text.length > MAX_BACKGROUND_REVIEW_CHARS) {
      throw new Error('memory: 后台整理返回内容超出字符上限。')
    }
    return ephemeral.text
  }
  if (agent.status !== 'idle') throw new Error('memory: 当前会话正在运行，请稍后再整理。')
  if (agent.inbox.nextTurn.length + agent.inbox.nextStep.length > 0) {
    throw new Error('memory: 当前会话还有待处理输入，请稍后再整理。')
  }
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('memory: LLM 服务不可用，无法后台整理。')
  const provider = agent.options.provider, model = agent.options.model
  if (provider === undefined || model === undefined) throw new Error('memory: 当前会话没有可用模型路由。')

  const streamAbort = new AbortController()
  const timeoutState = { expired: false }
  const timer = setTimeout(() => {
    timeoutState.expired = true
    streamAbort.abort(new Error('memory: 后台整理请求超时。'))
  }, BACKGROUND_REVIEW_TIMEOUT_MS)
  timer.unref()
  const combinedSignal = AbortSignal.any([signal, streamAbort.signal])

  let text = ''
  let streamExhausted = false
  let finishKind: string | undefined
  let iterator: AsyncIterator<import('@deepseek-ai/dsh-llm').StreamChunk> | undefined
  const messages = [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })]
  try {
    let stream: AsyncIterable<import('@deepseek-ai/dsh-llm').StreamChunk>
    if (typeof llm.prepareCall === 'function') {
      try {
        const prepared = await llm.prepareCall(
          { provider, model, maxTokens: 1024 },
          combinedSignal,
          (controls, modelInfo) => ({
            ...pickLowReasoningEffort(controls, modelInfo),
            maxTokens: 1024,
          }),
        )
        stream = prepared.stream({
          ...prepared.config,
          sessionId: agent.session.id,
          system: '',
          messages,
          signal: combinedSignal,
        })
      } catch (prepareError) {
        combinedSignal.throwIfAborted()
        if (
          typeof prepareError === 'object'
          && prepareError !== null
          && 'code' in prepareError
          && prepareError.code === 'NO_ADAPTER'
        ) {
          stream = llm.stream({
            provider,
            model,
            sessionId: agent.session.id,
            system: '',
            maxTokens: 1024,
            messages,
            signal: combinedSignal,
          })
        } else {
          throw prepareError
        }
      }
    } else {
      stream = llm.stream({
        provider,
        model,
        sessionId: agent.session.id,
        system: '',
        maxTokens: 1024,
        messages,
        signal: combinedSignal,
      })
    }

    iterator = stream[Symbol.asyncIterator]()
    while (true) {
      combinedSignal.throwIfAborted()
      const step = await iterator.next()
      if (step.done) {
        streamExhausted = true
        break
      }
      const chunk = step.value
      if (chunk.type === 'text-delta') {
        text += chunk.text
        if (text.length > MAX_BACKGROUND_REVIEW_CHARS) {
          streamAbort.abort(new Error('memory: 后台整理返回内容超出字符上限。'))
          throw new Error('memory: 后台整理返回内容超出字符上限。')
        }
      } else if (chunk.type === 'finish') {
        finishKind = chunk.reason.kind
      }
    }
  } catch (error) {
    signal.throwIfAborted()
    if (timeoutState.expired) {
      if (softStreamFailure) return undefined
      throw new Error('memory: 后台整理请求超时。')
    }
    if (softStreamFailure && !(error instanceof Error && error.message.includes('字符上限'))) {
      return undefined
    }
    throw error
  } finally {
    clearTimeout(timer)
    if (!streamAbort.signal.aborted) {
      streamAbort.abort(new Error('memory: background stream closed'))
    }
    if (!streamExhausted && iterator?.return !== undefined) {
      try {
        await iterator.return()
      } catch (closeError: unknown) {
        // Ignore adapter stream cleanup errors after cancellation or completion.
        void closeError
      }
    }
  }
  if (finishKind === 'error' || finishKind === 'aborted') {
    return undefined
  }
  const trimmed = text.trim()
  if (trimmed === '') {
    if (softStreamFailure) return undefined
    throw new Error('memory: 后台整理没有返回文本。')
  }
  return trimmed
}

async function backgroundText(ctx: Context, agent: Agent, prompt: string, signal: AbortSignal): Promise<string> {
  const result = await backgroundTextInternal(ctx, agent, prompt, signal, false)
  if (result === undefined) throw new Error('memory: 后台整理没有返回文本。')
  return result
}

async function tryBackgroundText(ctx: Context, agent: Agent, prompt: string, signal: AbortSignal): Promise<string | undefined> {
  return backgroundTextInternal(ctx, agent, prompt, signal, true)
}

const MEMORY_REVIEW_INSTRUCTION = '请检查下面这些当前会话可见的长期记忆，找出重复、可以合并或已经过时的条目。' +
  '只提出候选建议，不要编造用户事实，也不要要求删除用户没有明确要求删除的内容。' +
  '每条不超过 60 字，最多 5 条，按“- 建议：…”输出；没有需要整理的条目就输出“- 无”。'

/** 会话记忆巩固提取器的系统级指令文本。 */
export const CONSOLIDATE_INSTRUCTION = [
  '你是海马体记忆巩固提取器。请根据下面给出的当前会话真实用户原话片段，宁缺毋滥，提取 0 到 5 条值得长期或阶段性记住的候选记忆（没有高价值长期信息则直接输出 []）。',
  '严格要求：',
  '1. 只输出合法 JSON 数组，不要输出解释文字。每项格式：{"category":"user_fact"|"shared_experience","text":"简洁陈述句（<=80字）","seqs":[整数序号],"scope":"global"|"workspace"|"session","topic":"可选简短主题标签","replaces":"可选旧记忆ID","merge":["可选至少两个待合并旧记忆ID"]}。',
  '2. 一切以用户真实原话为准：严禁编造原话未出现的技术名词或专有实体，严禁反转否定极性（如“不吃/讨厌”绝不可写成肯定），严禁将搭子自身的模拟日程、虚拟小屋活动、模拟日记、一次性操作指令、普通问答、角色扮演台词或任何密钥/密码/证件号提取为用户事实或共同经历。',
  '3. 冲突覆盖与冗余合并优先以用户最新表述为准：若候选是对下方已有长期记忆的更正、偏好反转或状态更新，必须填写真实 replaces ID 替换旧记忆；若下方存在两条及以上高度重叠的碎片旧记忆可归并为一条更精炼的陈述，可填写 merge 数组（至少 2 个真实旧记忆 ID，且不可与 replaces 同时使用），避免新旧冲突或冗余碎片并存；每条 seqs 必须引用下方真实出现的 [seq=N] 序号。',
].join('\n')

/** 桌宠自由聊全局记忆巩固提取器的系统级指令文本。 */
export const PET_CONSOLIDATE_INSTRUCTION = [
  '你是海马体记忆巩固提取器。请根据下面给出的桌宠自由聊（avenlo-pet）真实用户原话片段，宁缺毋滥，提取 0 到 5 条值得长期或阶段性记住的候选记忆（没有高价值长期信息则直接输出 []）。',
  '严格要求：',
  '1. 只输出合法 JSON 数组，不要输出解释文字。每项格式：{"category":"user_fact"|"shared_experience","text":"简洁陈述句（<=80字）","seqs":[整数序号],"scope":"global","topic":"可选简短主题标签","replaces":"可选旧记忆ID","merge":["可选至少两个待合并旧记忆ID"]}。',
  '2. 桌宠自由聊不属于任何主会话或工作区，严禁输出 "scope":"session" 或 "scope":"workspace"（必须统一使用 "scope":"global"），一次性临时琐事请直接忽略不要提取。',
  '3. 一切以用户真实原话为准：严禁编造原话未出现的技术名词或专有实体，严禁反转否定极性（如“不吃/讨厌”绝不可写成肯定），严禁将搭子自身的模拟日程、虚拟小屋活动、模拟日记、一次性操作指令、普通问答、角色扮演台词或任何密钥/密码/证件号提取为用户事实或共同经历。',
  '4. 冲突覆盖与冗余合并优先以用户最新表述为准：若候选是对下方已有长期记忆的更正、偏好反转或状态更新，必须填写真实 replaces ID 替换旧记忆；若下方存在两条及以上高度重叠的碎片旧记忆可归并为一条更精炼的陈述，可填写 merge 数组（至少 2 个真实旧记忆 ID，且不可与 replaces 同时使用），避免新旧冲突或冗余碎片并存；每条 seqs 必须引用下方真实出现的 [seq=N] 序号。',
].join('\n')

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function localDayString(now = Date.now()): string {
  const date = new Date(now)
  const y = String(date.getFullYear()).padStart(4, '0')
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function toHygieneSummary(hygiene: MemoryDreamHygieneResult): NonNullable<MemoryConsolidateResult['hygieneSummary']> {
  const flakyIds = hygiene.flakyProceduralIds
  return {
    score: hygiene.report.score,
    stagedMergeDrafts: hygiene.stagedDrafts.length,
    duplicateClusters: hygiene.report.summary.duplicateClusterCount,
    contradictions: hygiene.report.summary.contradictionCount,
    attentionItems: hygiene.report.summary.attentionCount,
    ...(flakyIds !== undefined && flakyIds.length > 0
      ? { flakyProceduralCount: flakyIds.length, flakyProceduralIds: flakyIds }
      : {}),
  }
}

/** 远端巩固提取器返回的单条结构化候选记忆。 */
export interface ExtractedConsolidationCandidate {
  readonly category: 'user_fact' | 'shared_experience'
  readonly text: string
  readonly seqs: readonly number[]
  readonly scope?: 'global' | 'workspace' | 'session'
  readonly topic?: string
  readonly replaces?: string
  readonly merge?: readonly string[]
}

/**
 * 从巩固模型原始输出中提取并校验结构化候选记忆 JSON 数组。
 * @param rawText - 远端模型返回的原始文本（允许包含 Markdown 代码围栏）。
 * @returns 解析状态标记与清洗校验后的候选记忆列表。
 */
export function parseConsolidatedCandidates(rawText: string): {
  readonly ok: boolean
  readonly candidates: ExtractedConsolidationCandidate[]
} {
  const stripped = rawText
    .replace(/^```(?:json)?\s*/iu, '')
    .replace(/\s*```$/u, '')
    .trim()
  const start = stripped.indexOf('[')
  const end = stripped.lastIndexOf(']')
  if (start < 0 || end < start) return { ok: false, candidates: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(stripped.slice(start, end + 1))
  } catch (invalidJson) {
    // 模型未返回合法 JSON 数组时标明 parse-failed，绝不标记任何线索为已巩固。
    void invalidJson
    return { ok: false, candidates: [] }
  }
  if (!Array.isArray(parsed)) return { ok: false, candidates: [] }
  const items: ExtractedConsolidationCandidate[] = []
  for (const raw of parsed.slice(0, 5)) {
    if (!isPlainRecord(raw)) continue
    const category = raw['category'] === 'shared_experience' ? 'shared_experience' : raw['category'] === 'user_fact' ? 'user_fact' : undefined
    const text = typeof raw['text'] === 'string' ? raw['text'].trim() : ''
    const rawSeqs = Array.isArray(raw['seqs']) ? raw['seqs'] : []
    const seqs = [...new Set(rawSeqs.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0))]
      .sort((a, b) => a - b)
    if (category === undefined || text.length < 2 || Buffer.byteLength(text, 'utf8') > 1024 || seqs.length === 0) continue
    const rawScope = raw['scope']
    const scope = rawScope === 'global' || rawScope === 'workspace' || rawScope === 'session' ? rawScope : undefined
    const cleanedTopic = typeof raw['topic'] === 'string'
      ? raw['topic'].replaceAll(/[\x00-\x1f\x7f]/gu, '').replaceAll(/\s+/gu, ' ').trim()
      : ''
    const topic = cleanedTopic.length > 0 && cleanedTopic.length <= 48 ? cleanedTopic : undefined
    const replaces = typeof raw['replaces'] === 'string' && raw['replaces'].trim().length > 0 ? raw['replaces'].trim() : undefined
    let merge: readonly string[] | undefined
    if (replaces === undefined && Array.isArray(raw['merge'])) {
      const distinctMerge = [...new Set(
        raw['merge']
          .filter((item): item is string => typeof item === 'string')
          .map(item => item.trim())
          .filter(item => item.length > 0),
      )]
      if (distinctMerge.length >= 2) {
        merge = distinctMerge
      }
    }
    items.push({
      category,
      text,
      seqs,
      ...(scope === undefined ? {} : { scope }),
      ...(topic === undefined ? {} : { topic }),
      ...(replaces === undefined ? {} : { replaces }),
      ...(merge === undefined ? {} : { merge }),
    })
  }
  return { ok: true, candidates: items }
}

function readOwnUserTextFromEvent(ctx: Context, agent: Agent, event: SessionEvent): string | undefined {
  if (event.type !== 'user/message' || !agent.session.isOwnSeq(event.seq)) return undefined
  if (
    event.data.source.kind === 'user'
    && !('principal' in event.data.source && event.data.source.principal !== undefined)
  ) {
    const text = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
    if (!text.startsWith('[avenlo-companion:')) {
      return text.length > 0 ? text : undefined
    }
  }
  if (event.data.source.kind === 'avenlo-voice') {
    const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
    if (messageId === undefined) return undefined
    const verified = ctx.get('avenloVoicePresence')?.verifiedAsrTextForMessage?.(agent.session.id, messageId)?.trim()
    return verified !== undefined && verified.length > 0 ? verified : undefined
  }
  const sourceKind: string = event.data.source.kind
  if (sourceKind === 'avenlo-pet' && !('principal' in event.data.source && event.data.source.principal !== undefined)) {
    const messageId = typeof event.data.id === 'string' && event.data.id.length > 0 ? String(event.data.id) : undefined
    if (messageId === undefined) return undefined
    const verified = ctx.get('avenloPetPresence')?.verifiedPetTextForMessage?.(agent.session.id, messageId)?.trim()
    return verified !== undefined && verified.length > 0 ? verified : undefined
  }
  return undefined
}

type ObserveSessionEvents = (
  id: SessionId,
  signal: AbortSignal,
) => Promise<{ events: readonly SessionEvent[]; [Symbol.dispose](): void }>

/**
 * 执行三合一海马体记忆巩固（manual / compaction / dream）：
 * 复用单次 backgroundText 结构化提取，经 matchesMultiTurnWrite 多轮原话核验后，
 * 敏感内容、replaces/merge 冲突或升 global 一律转入 drafts[]，其余安全项直接提交并返回支持 revertWrite 的回执。
 * @param options - 巩固运行上下文、唯一存储、目标会话与触发原因。
 * @returns 本次巩固的已生效提交列表、转入待确认的草稿列表或静默跳过原因。
 */
export async function consolidateCues(options: {
  ctx: Context
  store: MemoryStore
  sessionId: string
  trigger: MemoryConsolidateTrigger
  dreamDay?: string
  signal: AbortSignal
  observe?: ObserveSessionEvents
  recallStrategy?: MemoryRecallStrategy
  trackBackgroundTask?: <T>(task: Promise<T>) => Promise<T>
}): Promise<MemoryConsolidateResult> {
  const { ctx, store, trigger, signal } = options
  signal.throwIfAborted()
  const runtimeDb = store.getRuntimeDb()
  if (runtimeDb.isClosed()) {
    return { committed: [], drafts: [], skippedReason: 'in-flight' }
  }
  const consolidation = store.getConsolidationRegistry()
  const trimmedSessionId = options.sessionId.trim()
  if (trimmedSessionId.length === 0) {
    return { committed: [], drafts: [], skippedReason: 'missing-session-id' }
  }
  const dreamDay = trigger === 'dream' ? (options.dreamDay ?? localDayString()) : undefined
  if (dreamDay !== undefined && store.getCueStatus(trimmedSessionId).lastDreamDay === dreamDay) {
    return { committed: [], drafts: [], skippedReason: 'already-dreamed-today' }
  }
  if (trigger === 'dream') {
    const companionSvc: unknown = ctx.get('avenloCompanion')
    if (
      isPlainRecord(companionSvc)
      && typeof companionSvc['silent'] === 'function'
      && Reflect.apply(companionSvc['silent'], companionSvc, []) === true
    ) {
      return { committed: [], drafts: [], skippedReason: 'silent' }
    }
    if (ctx.get('avenloVoicePresence')?.hasActiveCall() === true) {
      return { committed: [], drafts: [], skippedReason: 'voice-active' }
    }
  }

  const isPetSession = isPetEphemeralSession(trimmedSessionId)
  const agents = ctx.get('agents')
  const liveRoots = agents?.roots().filter(candidate => isLiveNonSubagentRoot(agents, candidate)) ?? []
  const agent = isPetSession
    ? (liveRoots.find(candidate => candidate.status === 'idle' && candidate.inbox.nextTurn.length + candidate.inbox.nextStep.length === 0) ?? liveRoots[0])
    : liveRoots.find(candidate => candidate.session.id === trimmedSessionId)
  if (agent === undefined) {
    return { committed: [], drafts: [], skippedReason: 'missing-root-session' }
  }
  const targetSessionId = isPetSession ? SessionId(trimmedSessionId) : agent.session.id
  const unconsolidated = store.listUnconsolidatedCues(targetSessionId)
  if (trigger === 'manual') {
    consolidation.clearParseFailure(targetSessionId)
  } else if (unconsolidated.length > 0 && consolidation.isParseBackedOff(targetSessionId, Date.now())) {
    return { committed: [], drafts: [], skippedReason: 'parse-failed-backoff' }
  }
  if (unconsolidated.length === 0 && trigger !== 'dream') {
    return { committed: [], drafts: [], skippedReason: 'no-unconsolidated-cues' }
  }
  if (agent.status !== 'idle' || agent.inbox.nextTurn.length + agent.inbox.nextStep.length > 0) {
    return { committed: [], drafts: [], skippedReason: 'agent-busy' }
  }
  if (consolidation.isInFlight(targetSessionId)) {
    return { committed: [], drafts: [], skippedReason: 'in-flight' }
  }
  const prelimView = isPetSession ? { sessionId: targetSessionId } : memoryView(ctx, targetSessionId)
  const leaseScopeKey = isPetSession
    ? `pet:${targetSessionId}`
    : prelimView.workspaceId !== undefined
      ? `workspace:${prelimView.workspaceId}`
      : `session:${targetSessionId}`
  const leaseOwnerId = `${String(process.pid)}:${targetSessionId}:${randomUUID().slice(0, 8)}`
  const lease = runtimeDb.acquireConsolidationLease(leaseScopeKey, leaseOwnerId, 60_000)
  if (lease === undefined) {
    return { committed: [], drafts: [], skippedReason: 'in-flight' }
  }
  const assertLeaseValid = () => {
    if (runtimeDb.isClosed() || !runtimeDb.isConsolidationLeaseValid(lease)) {
      throw new Error('memory: consolidation lease expired')
    }
  }
  consolidation.enterFlight(targetSessionId)
  const baseCommitSeq = store.getCommitSeq()
  try {
    if (unconsolidated.length === 0 && trigger === 'dream') {
      await store.syncIfStaleOnDisk({ readOnly: true }).catch(() => false)
      let hygiene: MemoryDreamHygieneResult
      try {
        hygiene = await store.runDreamHygiene({ view: prelimView, signal, maxDrafts: 3, beforeCommit: assertLeaseValid })
      } catch (hygieneError) {
        signal.throwIfAborted()
        if (hygieneError instanceof Error && hygieneError.message.includes('consolidation lease expired')) {
          return { committed: [], drafts: [], skippedReason: 'in-flight' }
        }
        throw hygieneError
      }
      if (!store.getRuntimeDb().isConsolidationLeaseValid(lease)) {
        return { committed: [], drafts: [], skippedReason: 'in-flight' }
      }
      const hygieneSummary = toHygieneSummary(hygiene)
      if (hygiene.stagedDrafts.length === 0) {
        return { committed: [], drafts: [], skippedReason: 'no-unconsolidated-cues', hygieneSummary }
      }
      await store.markCuesConsolidated(
        [],
        { sessionId: targetSessionId, ...(dreamDay === undefined ? {} : { dreamDay }) },
        signal,
      )
      return {
        committed: [],
        drafts: hygiene.stagedDrafts.map(d => ({ id: d.id, text: d.text, reason: 'dream-hygiene' })),
        hygieneSummary,
      }
    }
    const sourceTextBySeq = new Map<number, string>()
    const orderedUserEvents: { seq: number; text: string }[] = []
    const toolDerivedSeqs = new Set<number>()
    const blockedSecretCueIds: string[] = []
    const blockedDeniedCues: { id: string; seq: number }[] = []
    if (isPetSession) {
      const sortedCues = [...unconsolidated].sort((a, b) => a.seq - b.seq)
      for (const cue of sortedCues) {
        let denied = false
        try {
          refuseDeniedWrite(cue.snippet)
        } catch (deniedCue) {
          // 桌宠虚拟会话中的拒写线索不送入提炼提示，但保留在 orderedUserEvents 中以保持相邻/多轮一票否决一致。
          void deniedCue
          denied = true
        }
        if (denied) {
          blockedDeniedCues.push({ id: cue.id, seq: cue.seq })
          orderedUserEvents.push({ seq: cue.seq, text: cue.snippet })
          continue
        }
        try {
          refuseSecrets(cue.snippet)
        } catch (secretCue) {
          // 含密钥的桌宠线索禁止进入提炼提示，登记待消费清理避免永不标记巩固死循环。
          void secretCue
          blockedSecretCueIds.push(cue.id)
          continue
        }
        sourceTextBySeq.set(cue.seq, cue.snippet)
        orderedUserEvents.push({ seq: cue.seq, text: cue.snippet })
      }
    } else {
      let events: readonly SessionEvent[]
      if (options.observe !== undefined) {
        using observed = await options.observe(targetSessionId, signal)
        events = [...observed.events]
      } else {
        const query = ctx.get('sessionQuery')
        if (query === undefined) {
          return { committed: [], drafts: [], skippedReason: 'session-query-unavailable' }
        }
        using observed = await query.observeSession(targetSessionId, { signal, projectionMode: 'none' })
        events = [...observed.events]
      }

      for (const event of events) {
        if (event.type === 'user/message') {
          const userText = readOwnUserTextFromEvent(ctx, agent, event)
          if (userText !== undefined) {
            sourceTextBySeq.set(event.seq, userText)
            orderedUserEvents.push({ seq: event.seq, text: userText })
          }
        } else if (
          (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start')
          && agent.session.isOwnSeq(event.seq)
        ) {
          const toolCue = classifyToolCollaborationCue(event.data.name, event.data.arguments)
          if (toolCue !== undefined) {
            sourceTextBySeq.set(event.seq, toolCue.snippet)
            toolDerivedSeqs.add(event.seq)
          }
        }
      }
      orderedUserEvents.sort((a, b) => a.seq - b.seq)
    }

    const cueSeqSet = new Set(unconsolidated.map(cue => cue.seq))
    const sourceEntries = [...sourceTextBySeq.entries()]
      .filter(([seq]) => cueSeqSet.has(seq) && !store.isCueSeqSuppressed(targetSessionId, seq))
      .sort(([a], [b]) => a - b)
      .map(([seq, text]) => ({ seq, text }))
    if (sourceEntries.length === 0) {
      await store.markCuesConsolidated(
        unconsolidated.map(cue => cue.id),
        { sessionId: targetSessionId, ...(dreamDay === undefined ? {} : { dreamDay }) },
        signal,
      )
      return { committed: [], drafts: [], skippedReason: 'no-verified-user-sources' }
    }

    const view = isPetSession ? { sessionId: targetSessionId } : memoryView(ctx, targetSessionId)
    const promptEntries = sourceEntries.slice(-24)
    const existing = store.listConsolidationContext(view, promptEntries.map(entry => entry.text), 50)
    const existingLines = existing.map(row => `- [id=${row.id}] [${row.category}] ${row.text.slice(0, 100)}`)
    const sourceHeading = isPetSession
      ? '本会话（avenlo-pet 桌宠自由聊）待巩固已核验用户线索片段：'
      : '本会话待巩固真实用户原话片段：'
    const instruction = isPetSession ? PET_CONSOLIDATE_INSTRUCTION : CONSOLIDATE_INSTRUCTION
    const buildPrompt = (existingSubset: readonly string[], cueSubset: readonly { seq: number; text: string }[]) => [
      instruction,
      '',
      '当前可见已有长期记忆（供去重、replaces 与 merge 参考）：',
      existingSubset.join('\n') || '（空）',
      '',
      sourceHeading,
      cueSubset
        .map(entry => `[seq=${String(entry.seq)}] ${entry.text.replace(/\s+/gu, ' ').slice(0, 220)}`)
        .join('\n'),
    ].join('\n')

    const keptExistingLines = [...existingLines]
    const minExistingFloor = Math.min(12, keptExistingLines.length)
    const hardExistingFloor = Math.min(6, keptExistingLines.length)
    let prompt = buildPrompt(keptExistingLines, promptEntries)
    while (prompt.length > MAX_CONSOLIDATE_PROMPT_CHARS && keptExistingLines.length > minExistingFloor) {
      keptExistingLines.pop()
      prompt = buildPrompt(keptExistingLines, promptEntries)
    }
    while (prompt.length > MAX_CONSOLIDATE_PROMPT_CHARS && promptEntries.length > 1) {
      promptEntries.shift()
      prompt = buildPrompt(keptExistingLines, promptEntries)
    }
    while (prompt.length > MAX_CONSOLIDATE_PROMPT_CHARS && keptExistingLines.length > hardExistingFloor) {
      keptExistingLines.pop()
      prompt = buildPrompt(keptExistingLines, promptEntries)
    }

    const promptSeqSet = new Set(promptEntries.map(entry => entry.seq))
    const minPromptSeq = promptEntries[0]?.seq ?? Number.POSITIVE_INFINITY
    const consumableDeniedIds = blockedDeniedCues
      .filter(cue => cue.seq >= minPromptSeq || !sourceEntries.some(entry => entry.seq < cue.seq && !promptSeqSet.has(entry.seq)))
      .map(cue => cue.id)
    const consolidatedCueIds = [
      ...new Set([
        ...unconsolidated.filter(cue => promptSeqSet.has(cue.seq)).map(cue => cue.id),
        ...blockedSecretCueIds,
        ...consumableDeniedIds,
      ]),
    ]

    const rawResponse = await tryBackgroundText(ctx, agent, prompt, signal)
    if (rawResponse === undefined) {
      return { committed: [], drafts: [], skippedReason: 'llm-failed' }
    }
    if (runtimeDb.isClosed() || !runtimeDb.isConsolidationLeaseValid(lease)) {
      return { committed: [], drafts: [], skippedReason: 'in-flight' }
    }
    const parsed = parseConsolidatedCandidates(rawResponse)
    if (!parsed.ok) {
      if (trigger !== 'manual') consolidation.recordParseFailure(targetSessionId, Date.now())
      return { committed: [], drafts: [], skippedReason: 'parse-failed' }
    }
    consolidation.clearParseFailure(targetSessionId)
    const committed: MemoryConsolidateResult['committed'] = []
    const drafts: MemoryConsolidateResult['drafts'] = []
    const vetoedCueSeqs = new Set<number>()
    const vetoedDeniedSeqs = new Set<number>()
    const failedCandidateSeqs = new Set<number>()
    let leaseExpired = false
    const baseDetailLabel = trigger === 'dream'
      ? '睡前海马体记忆巩固'
      : trigger === 'compaction'
        ? '长对话压缩记忆巩固'
        : '手动海马体记忆巩固'
    const detailLabel = isPetSession ? `${baseDetailLabel}（avenlo-pet）` : baseDetailLabel

    for (const candidate of parsed.candidates) {
      try {
        const validSeqs = candidate.seqs.filter(seq => sourceTextBySeq.has(seq) && !store.isCueSeqSuppressed(targetSessionId, seq))
        if (validSeqs.length === 0) continue
        const adjacentEvents = new Set<typeof orderedUserEvents[number]>()
        const minValidSeq = Math.min(...validSeqs)
        for (const seq of validSeqs) {
          const nextEntry = orderedUserEvents.find(entry => entry.seq > seq)
          if (nextEntry !== undefined) adjacentEvents.add(nextEntry)
        }
        const adjacentDeniedEvents = [...adjacentEvents]
          .filter((entry) => {
            try {
              refuseDeniedWrite(entry.text)
              return false
            } catch (denied) {
              // 紧随其后的用户消息存在“不要记/取消记忆”时纳入多轮一票否决列表。
              void denied
              return true
            }
          })
        // 跨中间回合的定向否认（如后续明确指出“别记我喜欢乌龙茶”）同样触发一票否决，而不误伤无关早期记忆。
        const targetedLaterDeniedEvents = orderedUserEvents
          .filter((entry) => {
            if (entry.seq <= minValidSeq || adjacentEvents.has(entry)) return false
            try {
              refuseDeniedWrite(entry.text)
              return false
            } catch {
              return denialTargetsCandidate(entry.text, candidate.text)
            }
          })
        const allDeniedEvents = [...adjacentDeniedEvents, ...targetedLaterDeniedEvents]
        const laterDenials = allDeniedEvents.map(entry => entry.text)
        if (laterDenials.length > 0) {
          for (const seq of validSeqs) vetoedCueSeqs.add(seq)
          for (const entry of allDeniedEvents) vetoedDeniedSeqs.add(entry.seq)
        }
        const selectedTexts = validSeqs.map(seq => sourceTextBySeq.get(seq) ?? '').filter(Boolean)
        const multiTurnInputs = [...selectedTexts, ...laterDenials]
        if (!matchesMultiTurnWrite(multiTurnInputs, candidate.text) && !passesSemanticSafetyGate(multiTurnInputs, candidate.text)) continue

        const combinedSource = selectedTexts.join('\n')
        try {
          refuseSecrets(combinedSource)
          refuseSecrets(candidate.text)
        } catch (secretError) {
          // 双重守卫确保任何敏感密钥不会进入长期记录或草稿。
          void secretError
          continue
        }

        const inferredKind = defaultScopeKind(combinedSource)
        const isTemp = isTemporaryMemory(combinedSource)
        let targetScope: MemoryScope
        if (isPetSession) {
          // 桌宠虚拟会话不属于主会话或工作区，禁止落盘孤儿 session 作用域，统一归入 global 并走草稿确认边界。
          targetScope = { kind: 'global' }
        } else if (candidate.scope === 'global') {
          targetScope = { kind: 'global' }
        } else if (isTemp) {
          targetScope = { kind: 'session', sessionId: view.sessionId }
        } else if (candidate.scope === 'workspace' && view.workspaceId !== undefined) {
          targetScope = { kind: 'workspace', workspaceId: view.workspaceId }
        } else if (candidate.scope === 'session') {
          targetScope = { kind: 'session', sessionId: view.sessionId }
        } else {
          targetScope = defaultScope(combinedSource, view)
        }

        let explicitReplaces: MemoryId | undefined
        let invalidReplaces = false
        if (candidate.replaces !== undefined) {
          const candidateId = memoryId(candidate.replaces)
          if (store.get(candidateId, view) !== undefined) {
            explicitReplaces = candidateId
          } else {
            invalidReplaces = true
          }
        }
        let explicitMerge: readonly MemoryId[] | undefined
        let invalidMerge = false
        if (explicitReplaces === undefined && !invalidReplaces && candidate.merge !== undefined) {
          const validMergeIds: MemoryId[] = []
          for (const rawId of candidate.merge) {
            const candidateId = memoryId(rawId)
            if (store.get(candidateId, view) !== undefined) {
              validMergeIds.push(candidateId)
            }
          }
          if (validMergeIds.length >= 2) {
            explicitMerge = validMergeIds
          } else {
            invalidMerge = true
          }
        }

        const isPromise = isExplicitPromiseText(candidate.text) || isExplicitPromiseText(combinedSource)
        const defaultPromiseExpiry = isPromise && (targetScope.kind === 'global' || targetScope.kind === 'workspace')
          ? new Date(Date.now() + PROMISE_DEFAULT_TTL_MS).toISOString()
          : undefined
        const hasToolSeq = validSeqs.some(seq => toolDerivedSeqs.has(seq))
        const userOnlyTexts = validSeqs
          .filter(seq => !toolDerivedSeqs.has(seq))
          .map(seq => sourceTextBySeq.get(seq) ?? '')
          .filter(Boolean)
        const supportedByUserOnly = userOnlyTexts.length > 0 && (
          matchesMultiTurnWrite([...userOnlyTexts, ...laterDenials], candidate.text)
          || passesSemanticSafetyGate([...userOnlyTexts, ...laterDenials], candidate.text)
        )
        const toolDerivedCandidate = hasToolSeq && !supportedByUserOnly
        let safeCandidateTopic: string | undefined
        if (candidate.topic !== undefined) {
          try {
            refuseSecrets(candidate.topic)
            safeCandidateTopic = candidate.topic
          } catch {
            safeCandidateTopic = undefined
          }
        }
        const inferredMeta = inferMemoryMetadata({
          text: candidate.text,
          category: candidate.category,
          scopeKind: targetScope.kind,
          detail: detailLabel,
          ...(safeCandidateTopic === undefined ? {} : { topic: safeCandidateTopic }),
        })
        // 工具协作线索（含混拼无关用户 seq 洗白）严禁伪造行为纠偏 feedback 或直接写入 global 作用域；非 shared_experience 强制入草稿。
        if (toolDerivedCandidate && (inferredMeta.kind === 'feedback' || targetScope.kind === 'global')) {
          continue
        }
        const toolOnlyRequiresDraft = toolDerivedCandidate && candidate.category !== 'shared_experience'
        const resolvedTopic = safeCandidateTopic ?? inferredMeta.topic

        const proposal: MemoryProposal = {
          category: candidate.category,
          text: candidate.text,
          source: {
            sessionId: targetSessionId,
            seqs: validSeqs,
            detail: detailLabel,
            nature: 'reported',
          },
          scope: targetScope,
          domain: inferredMeta.domain,
          kind: inferredMeta.kind,
          mastery: inferredMeta.mastery,
          facets: inferredMeta.facets,
          trustTier: toolOnlyRequiresDraft ? 'T3_UNTRUSTED' : 'T2_CONSOLIDATED',
          ...(resolvedTopic === undefined ? {} : { topic: resolvedTopic }),
          ...(inferredMeta.contextCondition === undefined ? {} : { contextCondition: inferredMeta.contextCondition }),
          ...(defaultPromiseExpiry === undefined ? {} : { expiresAt: defaultPromiseExpiry }),
          ...(explicitReplaces === undefined ? {} : { replaces: explicitReplaces }),
          ...(explicitMerge === undefined ? {} : { merge: explicitMerge }),
        }
        const prepared = store.prepareWrite(proposal, view)
        const sensitive = needsSensitiveConfirmation(prepared.text, prepared.source.detail)
        const conflict = prepared.replaces !== undefined || prepared.merge !== undefined || invalidReplaces || invalidMerge
        const globalUpgrade = targetScope.kind === 'global'
          && (inferredKind !== 'global' || (isPetSession && candidate.scope !== undefined && candidate.scope !== 'global'))
        const workspaceUpgrade = targetScope.kind === 'workspace' && inferredKind === 'session'
        const zeroOverlapParaphrase = hasSameLanguageZeroOverlap([combinedSource], candidate.text)
        const cautiousMode = store.cautious()

        if (sensitive || conflict || globalUpgrade || workspaceUpgrade || zeroOverlapParaphrase || cautiousMode || toolOnlyRequiresDraft) {
          const reason: NonNullable<MemoryDraft['draftReason']> = sensitive
            ? 'sensitive'
            : conflict
              ? 'conflict'
              : toolOnlyRequiresDraft
                ? 'tool-derived'
                : globalUpgrade || workspaceUpgrade
                  ? 'scope-upgrade'
                  : zeroOverlapParaphrase
                    ? 'unverified-paraphrase'
                    : 'cautious'
          const draft = await store.propose(
            prepared,
            signal,
            view,
            combinedSource,
            false,
            undefined,
            { deferSensitiveConfirmation: true, draftReason: reason, beforeCommit: assertLeaseValid },
          )
          drafts.push({ id: draft.id, text: draft.text, reason: reason === 'tool-derived' ? 'cautious' : reason })
        } else {
          try {
            const written = await store.remember(proposal, view, signal, {
              approval: `consolidate:${trigger}`,
              verifiedSourceText: combinedSource,
              baseCommitSeq,
              beforeCommit: assertLeaseValid,
            })
            if (written.state === 'active' && written.record !== undefined) {
              committed.push({
                id: written.record.id,
                text: written.record.text,
                sourceRefs: validSeqs.map(seq => `${targetSessionId}#${String(seq)}`),
              })
            } else if (written.state === 'draft' && written.draft !== undefined) {
              drafts.push({ id: written.draft.id, text: written.draft.text, reason: written.draft.draftReason ?? 'cautious' })
            }
          } catch (rememberError) {
            signal.throwIfAborted()
            const msg = rememberError instanceof Error ? rememberError.message : ''
            if (/冲突|conflicts|replaces|merge/iu.test(msg)) {
              const fallbackDraft = await store.propose(
                prepared,
                signal,
                view,
                combinedSource,
                false,
                undefined,
                { deferSensitiveConfirmation: true, draftReason: 'conflict', beforeCommit: assertLeaseValid },
              )
              drafts.push({ id: fallbackDraft.id, text: fallbackDraft.text, reason: 'conflict' })
            } else {
              throw rememberError
            }
          }
        }
      } catch (candidateError) {
        signal.throwIfAborted()
        const errMsg = candidateError instanceof Error ? candidateError.message : ''
        if (errMsg.includes('consolidation lease expired')) {
          leaseExpired = true
          break
        }
        for (const seq of candidate.seqs) failedCandidateSeqs.add(seq)
      }
    }

    if (leaseExpired) {
      return { committed, drafts, skippedReason: 'in-flight' }
    }

    if (parsed.candidates.length > 0 && committed.length === 0 && drafts.length === 0) {
      if (isPetSession) {
        const rejectedConsumableIds = [
          ...new Set([
            ...blockedSecretCueIds,
            ...unconsolidated.filter(cue => vetoedCueSeqs.has(cue.seq)).map(cue => cue.id),
            ...blockedDeniedCues.filter(cue => vetoedDeniedSeqs.has(cue.seq)).map(cue => cue.id),
          ]),
        ]
        if (rejectedConsumableIds.length > 0) {
          await store.markCuesConsolidated(rejectedConsumableIds, { sessionId: targetSessionId }, signal)
        }
      }
      return { committed: [], drafts: [], skippedReason: 'candidates-rejected' }
    }

    const failedCueIds = new Set(unconsolidated.filter(cue => failedCandidateSeqs.has(cue.seq)).map(cue => cue.id))
    const finalConsolidatedCueIds = consolidatedCueIds.filter(id => !failedCueIds.has(id))
    if (finalConsolidatedCueIds.length > 0 || dreamDay !== undefined) {
      await store.markCuesConsolidated(
        finalConsolidatedCueIds,
        { sessionId: targetSessionId, ...(dreamDay === undefined ? {} : { dreamDay }) },
        signal,
      )
    }
    let hygieneSummary: MemoryConsolidateResult['hygieneSummary']
    if (trigger === 'dream' && !signal.aborted && !runtimeDb.isClosed() && runtimeDb.isConsolidationLeaseValid(lease)) {
      try {
        const hygiene = await store.runDreamHygiene({ view, signal, maxDrafts: 2, beforeCommit: assertLeaseValid })
        for (const staged of hygiene.stagedDrafts) {
          drafts.push({ id: staged.id, text: staged.text, reason: 'dream-hygiene' })
        }
        hygieneSummary = toHygieneSummary(hygiene)
      } catch (hygieneError) {
        signal.throwIfAborted()
        if (hygieneError instanceof Error && hygieneError.message.includes('consolidation lease expired')) {
          return { committed, drafts, skippedReason: 'in-flight' }
        }
        throw hygieneError
      }
    }
    if (committed.length > 0 && !signal.aborted && !runtimeDb.isClosed()) {
      if (options.recallStrategy === 'model-first') {
        const task = enrichMemoryCardsWithModel({ ctx, agent, store, view, signal, maxBatch: 8 }).catch(() => {})
        void options.trackBackgroundTask?.(task)
      }
      if (store.getResolvedEmbedding().mode !== 'lexical') {
        const task = store.warmVectorsAsync(signal, 32).catch(() => {})
        void options.trackBackgroundTask?.(task)
      }
    }
    return { committed, drafts, ...(hygieneSummary === undefined ? {} : { hygieneSummary }) }
  } finally {
    consolidation.leaveFlight(targetSessionId)
    if (!runtimeDb.isClosed()) {
      runtimeDb.releaseConsolidationLease(lease)
    }
  }
}

function ownerReply<T>(read: () => T): Promise<T> {
  return new Promise((resolve) => { resolve(read()) })
}

/** 用户记忆簿；所有查看/更正/忘记均复用原 Host 真源。 */
export class MemoryUiRemote extends TypertRemoteService {
  /** Subscribe to the local owner's committed memory revisions without exposing records.
   * @param signal - Ends the owner view subscription.
   * @returns Initial and subsequent revision numbers.
   */
  @Remote({ mode: 'stream' })
  watchChanges(signal: AbortSignal): AsyncIterable<number> {
    return this.store.watchChanges(this.ownerControl(signal))
  }
  /**
   * @param ctx - 原 Host fiber。
   * @param store - 已打开的唯一记忆拥有者。
   * @param host - 真实问答批准入口。
   * @param lifetime - 所属插件的生命周期。
   * @param observe - 可选原会话事件流快照读取函数。
   */
  constructor(
    ctx: Context,
    private readonly store: MemoryStore,
    private readonly host: MemoryHost,
    private readonly lifetime: AbortSignal,
    private readonly observe?: ObserveSessionEvents,
    private readonly getRecallStrategy?: () => MemoryRecallStrategy,
    private readonly trackBackgroundTask?: <T>(task: Promise<T>) => Promise<T>,
  ) {
    super(ctx, 'avenloMemoryUi', { namespace: 'avenloMemory' })
  }

  private resolveOwnerSignal(signal?: AbortSignal): AbortSignal {
    return this.ownerControl(signal ?? this.ctx.invocation?.signal ?? new AbortController().signal)
  }

  private ownerControl(signal: AbortSignal): AbortSignal {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new Error('memory: 仅Host拥有者可以管理全局记忆。')
    const combined = AbortSignal.any([this.lifetime, signal]); combined.throwIfAborted(); return combined
  }

  private ownerOverlap(first: MemoryScope, second: MemoryScope): boolean {
    const workspace = first.kind === 'workspace' ? first : second.kind === 'workspace' ? second : undefined
    const session = first.kind === 'session' ? first : second.kind === 'session' ? second : undefined
    const registry = this.ctx.get('workspaceRegistry')
    if (workspace === undefined || session === undefined || registry === undefined) throw new Error('memory: 无法核对工作区成员关系。')
    const memberships = registry.list().filter(w => w.sessionIds.includes(session.sessionId))
    if (memberships.length > 1) throw new Error('memory: 当前会话具有多个工作区成员关系。')
    const target = registry.list().find(w => w.id === workspace.workspaceId)
    if (target === undefined) throw new Error('memory: 原工作区不存在，无法核对成员关系。')
    return target.sessionIds.includes(session.sessionId)
  }

  /** 全局人类管理视图，不依赖Agent或选中的Session。
   * @param filter - 范围种类过滤，不改变模型scope。
   * @param pendingPage - 草稿页码。
   * @param approvedPage - 当前条目页码。
   * @param historyPage - 历史页码。
   * @param evolutionPage - 演化页码。
   * @param signal - 界面请求取消信号。
   * @returns 同一Store有界只读页面。
   */
  @Remote
  async ownerOverview(
    filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number,
    signal: AbortSignal,
  ): Promise<MemoryOverview> {
    this.ownerControl(signal)
    await this.store.syncIfStaleOnDisk().catch(() => false)
    return this.store.ownerOverview(filter, pendingPage, approvedPage, historyPage, evolutionPage)
  }

  /**
   * 人类管理页在全库现状中搜索，先过滤后分页；不是模型召回入口。
   * @param filter - 使用范围过滤。
   * @param pendingPage - 原有草稿页码。
   * @param approvedPage - 搜索结果页码。
   * @param historyPage - 原有历史页码。
   * @param evolutionPage - 原有演化页码。
   * @param query - 至多256字符正文/来源说明查询及独立来源过滤。
   * @param signal - 当前人类界面请求取消。
   * @returns 同一Store的只读搜索结果；不改范围或写使用统计。
   */
  @Remote
  async ownerSearch(
    filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number,
    query: MemoryOwnerQuery, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    this.ownerControl(signal)
    await this.store.syncIfStaleOnDisk().catch(() => false)
    return this.store.ownerOverview(filter, pendingPage, approvedPage, historyPage, evolutionPage, query)
  }

  /**
   * 只读核对长期账本完整性；owner UI 不需要选中 Session 或 Agent。
   * @param signal - 当前界面请求及插件生命周期取消信号。
   * @returns 读取/解析失败也以报告返回，不向界面抛出崩溃。
   */
  @Remote
  async verifyLedger(signal: AbortSignal): Promise<MemoryLedgerReport> {
    return this.store.verifyLedger(this.ownerControl(signal))
  }

  /**
   * 用户更新同一事实的排序元数据，不修改事实或扩大其范围。
   * @param id - 当前有效记忆版本。
   * @param update - 置顶或0–100重要度。
   * @param expected - 界面原元数据；为空表示当时尚未设置。
   * @param signal - 请求取消，提交前检查。
   * @returns 已落盘元数据；memories.json和来源保持原样。
   */
  @Remote
  setOwnerPreference(
    id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal,
  ): Promise<MemoryPreference> {
    return this.store.setOwnerPreference(id, update, expected, this.ownerControl(signal))
  }

  /** Update ordering for a fact visible to the selected root Session.
   * @param agent - Root Session resolved by the Host.
   * @param id - Current version of the visible fact.
   * @param update - Pin and importance changes.
   * @param expected - Preference shown by the editor before the change.
   * @param signal - Cancellation before persistence.
   * @returns Saved preference from the existing fact owner.
   */
  @Remote
  setSessionPreference(
    agent: Agent, id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal,
  ): Promise<MemoryPreference> {
    const { combined, view } = this.control(agent, this.ownerControl(signal))
    return this.store.setOwnerPreference(id, update, expected, combined, view)
  }

  /** 保存Host精确预览，客户端不能指定来源、owner或confirmed。
   * @param command - 用户直接编辑的意图。
   * @param signal - 当前编辑/插件生命周期。
   * @returns 用于同一确认界面的Host预览；提交只收身份。
   */
  @Remote
  prepareOwner(command: MemoryOwnerCommand, signal: AbortSignal): Promise<MemoryOwnerPlan> {
    return ownerReply(() => {
      const combined = this.ownerControl(signal)
      if (command.kind === 'remember' || command.kind === 'changeScope') {
        const scope = command.scope
        if (scope !== undefined && !this.store.ownerScopeKnown(scope)) {
          const agents = this.ctx.get('agents')
          const known = scope.kind === 'session'
            ? agents?.roots().some(a => a.session.id === scope.sessionId && isLiveNonSubagentRoot(agents, a))
            : scope.kind === 'workspace' && this.ctx.get('workspaceRegistry')?.list().some(w => w.id === scope.workspaceId)
          if (!known) throw new Error('memory: 请选择已存在的真实范围。')
        }
      }
      return this.store.prepareOwner(command, combined, (first, second) => this.ownerOverlap(first, second))
    })
  }

  /** 提交本Host登记的精确预览，拒绝取消/陈旧/重放。
   * @param planId - Host一次性预览身份。
   * @param signal - 当前提交及插件生命周期。
   * @returns 实际提交结果。
   */
  @Remote
  async commitOwner(planId: string, signal: AbortSignal): Promise<MemoryOwnerResult> {
    return this.store.commitOwner(planId, this.ownerControl(signal))
  }

  /** 放弃预览，不写入。
   * @param planId - Host一次性预览身份。
   * @param signal - 当前请求及插件生命周期。
   */
  @Remote
  cancelOwner(planId: string, signal: AbortSignal): Promise<void> {
    return ownerReply(() => { this.ownerControl(signal); this.store.cancelOwner(planId) })
  }

  /**
   * 为用户分页查看草稿、现状和演化历史，不使用空模型查询。
   * @param pendingPage - 从0开始的待批页，每页最多8条，对齐批准卡上限。
   * @param approvedPage - 从0开始的已记忆页，每页20条。
   * @param historyPage - 从0开始的历史页，每页20条，独立于现状。
   * @param evolutionPage - 从0开始的演化页，每页20条。
   * @param signal - 当前界面请求取消信号。
   * @returns 同一存储快照中的列表与页数。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   */
  @Remote
  async overview(
    agent: Agent, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    const { combined, view } = this.control(agent, signal)
    await this.store.syncIfStaleOnDisk().catch(() => false)
    return this.store.sessionOverview(view, 'all', pendingPage, approvedPage, historyPage, evolutionPage, undefined, combined)
  }

  /**
   * 会话记忆簿在当前可见范围内按范围、分类与关键词过滤后分页查看。
   * @param agent - 官方解析的确切 live 根 Agent。
   * @param filter - 范围种类筛选（all / global / workspace / session）。
   * @param pendingPage - 草稿页码。
   * @param approvedPage - 现役条目页码。
   * @param historyPage - 历史条目页码。
   * @param evolutionPage - 演化记录页码。
   * @param query - 正文查询词、来源与分类过滤。
   * @param signal - 界面请求取消信号。
   * @returns 当前会话可见范围内的有界只读页面。
   */
  @Remote
  async sessionSearch(
    agent: Agent,
    filter: MemoryOwnerFilter,
    pendingPage: number,
    approvedPage: number,
    historyPage: number,
    evolutionPage: number,
    query: MemoryOwnerQuery,
    signal: AbortSignal,
  ): Promise<MemoryOverview> {
    const { combined, view } = this.control(agent, signal)
    await this.store.syncIfStaleOnDisk().catch(() => false)
    return this.store.sessionOverview(view, filter, pendingPage, approvedPage, historyPage, evolutionPage, query, combined)
  }

  /**
   * 当前会话用户直接打开官方提问卡；不发送 prompt、followup 或模型请求。
   * @param agent - 官方 lookup 从当前 Session 身份解析的主 Agent。
   * @param ids - 本页或用户选中的草稿身份；空列表不弹卡。
   * @param signal - 当前界面请求取消信号。
   * @returns 一次用户回答的批准/拒绝结果，未选中项仍保留。
   */
  @Remote
  review(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<MemoryDecision> {
    const { combined, view } = this.control(agent, signal)
    if (ids.length === 0) return Promise.resolve({ approve: [], reject: [] })
    return this.host.confirm(ids, { agent, signal: combined, view })
  }

  /**
   * 在用户选定的原会话投递一次记忆整理请求；不写存储、不新增模型调用。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param signal - 入队前取消信号；入队后不取消会话。
   * @returns 仅表示用户消息已入队，候选与结果由原会话展示。
   */
  @Remote
  async requestReview(agent: Agent, signal: AbortSignal): Promise<{ text: string }> {
    const { combined, view } = this.control(agent, signal)
    const records = this.store.listApproved(view)
    const listing = records.slice(0, 80).map((record, index) =>
      `${index + 1}. [${record.category}] ${record.text}`).join('\n').slice(0, 6000)
    const result = await backgroundText(this.ctx, agent,
      `${MEMORY_REVIEW_INSTRUCTION}\n\n当前可见的长期记忆：\n${listing || '（空）'}`, combined)
    return { text: result }
  }

  private control(agent: Agent, signal: AbortSignal): { combined: AbortSignal; view: MemoryView } {
    const principalKind: string | undefined = this.ctx.invocation?.peer.principal.kind
    if (principalKind !== undefined && principalKind !== 'owner') {
      throw new Error('memory: 仅Host拥有者可以管理全局记忆。')
    }
    const combined = AbortSignal.any([this.lifetime, signal]); combined.throwIfAborted()
    const agents = this.ctx.get('agents')
    if (!isLiveNonSubagentRoot(agents, agent)) throw new Error('memory: 请选择一个当前主会话。')
    return { combined, view: memoryView(this.ctx, agent.session.id) }
  }
  private scope(kind: MemoryScope['kind'], view: MemoryView): MemoryScope {
    if (kind === 'global') return { kind: 'global' }
    if (kind === 'session') return { kind: 'session', sessionId: view.sessionId }
    if (view.workspaceId === undefined) throw new Error('memory: 官方工作区未就绪或当前会话未加入工作区，未修改范围。')
    return { kind: 'workspace', workspaceId: view.workspaceId }
  }
  private input(agent: Agent, text: string, category: MemoryCategory, scope: MemoryScope, expiresAt?: string): MemoryProposal {
    return { text, category, scope, source: { sessionId: agent.session.id, seqs: [], detail: '用户在记忆簿直接编辑', nature: 'reported' },
      ...expiresAt === undefined || expiresAt === '' ? {} : { expiresAt } }
  }

  /** 用户手动保存，谨慎模式仍先留草稿；敏感内容先显示确认。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param text - 待匹配或保留的完整正文；不在此截断。
   * @param category - 用户事实、AI背景或共同经历的归属。
   * @param scope - 由 Host 裁定的事实可见范围。
   * @param expiresAt - 可选严格 ISO UTC 到期时间；留空清除到期。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际生效/草稿或取消，不伪造保存成功。
   */
  @Remote
  remember(
    agent: Agent, text: string, category: MemoryCategory, scope: MemoryScope['kind'] | undefined,
    expiresAt: string | undefined, signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    const { combined, view } = this.control(agent, signal)
    const cleanExpiresAt = expiresAt === '' ? undefined : expiresAt
    const inferredKind = defaultScopeKind(text, cleanExpiresAt)
    const selected = scope === undefined ? defaultScope(text, view, cleanExpiresAt) : this.scope(scope, view)
    const input = this.input(agent, text, category, selected, expiresAt)
    const explicitGlobalUpgrade = scope === 'global' && inferredKind !== 'global'
    return this.host.write(input, view, { agent, signal: combined, view }, needsSensitiveConfirmation(text) || explicitGlobalUpgrade)
  }

  /** 用户更正可见条目，保持原范围；旧行与审计保留。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param text - 待匹配或保留的完整正文；不在此截断。
   * @param expiresAt - 可选严格 ISO UTC 到期时间；留空清除到期。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 新更正版本或取消，旧行不复活。
   */
  @Remote
  correct(
    agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    const { combined, view } = this.control(agent, signal)
    const old = this.store.get(id, view)
    if (old === undefined) throw new Error('memory: 当前条目已失效或不可见。')
    const input = { ...this.input(agent, text, old.category, old.scope, expiresAt), replaces: old.id }
    if (needsSensitiveConfirmation(text)) return this.host.write(input, view, { agent, signal: combined, view }, true)
    return this.store.correct(input, view, combined, { confirmed: true, approval: 'user-edit' })
  }

  /** 只解析当前工作区/会话身份；提升到 global 或跨会话将他人 global 降级为 session 均须确认。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param kind - 目标范围种类。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 范围更正版本或取消；扩为 global 或跨会话收敛需确认。
   */
  @Remote
  changeScope(agent: Agent, id: MemoryId, kind: MemoryScope['kind'], signal: AbortSignal): Promise<MemoryWriteResult | { cancelled: true }> {
    const { combined, view } = this.control(agent, signal)
    const old = this.store.get(id, view)
    if (old === undefined) throw new Error('memory: 当前条目已失效或不可见。')
    const input = { ...this.input(agent, old.text, old.category, this.scope(kind, view), old.expiresAt), replaces: id }
    const crossSessionDowngrade = kind === 'session'
      && old.scope.kind === 'global'
      && (old.source.kind === 'owner-ui' || old.source.kind === 'subagent-proposal' || old.source.sessionId !== view.sessionId)
    if ((kind === 'global' && old.scope.kind !== 'global') || crossSessionDowngrade) {
      return this.host.write(input, view, { agent, signal: combined, view }, true)
    }
    return this.store.correct(input, view, combined, { confirmed: true, approval: 'user-scope' })
  }

  /** 用户点名忘记当前显示条目；执行原失效图与近期清理，不唤醒模型。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param ids - 用户选择或工具点名的稳定条目身份。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际完成忘记的身份。
   */
  @Remote
  async forget(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<{ forgotten: MemoryId[] }> {
    const { combined, view } = this.control(agent, signal)
    if (ids.length < 1 || ids.length > 20 || new Set(ids).size !== ids.length) throw new Error('memory: 需要1–20个不同条目。')
    const records = ids.map((id) => { const row = this.store.getForgettable(id, view); if (!row) throw new Error('memory: 条目已失效或不可见。'); return row })
    await this.store.forget(ids, combined, records, view)
    return { forgotten: ids }
  }

  /** 用户撤销可见演化，生成新更正链；已变化时失败且保留实际状态。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param id - 待操作的稳定条目或演化身份，不接受列表序号。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 新建的可见恢复版本。
   */
  @Remote
  undo(agent: Agent, id: string, signal: AbortSignal): Promise<MemoryRecord[]> {
    const { combined, view } = this.control(agent, signal)
    return this.store.undo(id, view, combined)
  }

  /**
   * 聊天内工具芯片一键撤销本次记忆写入：命中未撤销演化时恢复旧事实，纯新增时仅局部软删自身与直接派生子项。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param id - 本次工具写入返回的稳定记忆身份。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 实际执行的撤回模式、恢复记录与受影响身份。
   */
  @Remote
  async revertWrite(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<MemoryRevertResult> {
    const { combined, view } = this.control(agent, signal)
    return this.store.revertWrite(id, view, combined)
  }

  /** 谨慎模式只归用户入口，模型没有开关工具。
   * @param agent - 官方解析的确切 live 根 Agent，不能使用父会话身份代替。
   * @param enabled - 用户入口明确选择的开关值。
   * @param signal - 等待和原子提交开始前的取消信号；提交后不回滚。
   * @returns 已成功提交的用户谨慎设置。
   */
  @Remote
  async setCautious(agent: Agent, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }> {
    const { combined } = this.control(agent, signal)
    await this.store.setCautious(enabled, combined)
    return { enabled: this.store.cautious() }
  }

  /**
   * 当前会话删除单条可见近期要点。
   * @param agent - 官方解析的确切 live 根 Agent。
   * @param id - 近期要点身份。
   * @param signal - 界面取消信号。
   * @returns 删除结果。
   */
  @Remote
  async removeRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ removed: boolean }> {
    const { combined, view } = this.control(agent, signal)
    return { removed: await this.store.removeRecentNote(id, combined, view) }
  }

  /**
   * 当前会话撤回单条近期要点的跨会话共享，将其收敛回原会话。
   * @param agent - 官方解析的确切 live 根 Agent。
   * @param id - 近期要点身份。
   * @param signal - 界面取消信号。
   * @returns 更新后的共享状态。
   */
  @Remote
  async unshareRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }> {
    const { combined, view } = this.control(agent, signal)
    const updated = await this.store.unshareRecentNote(id, combined, view)
    return { id: updated.id, sharing: 'session' }
  }

  /**
   * 全局人类管理页删除单条近期要点。
   * @param id - 近期要点身份。
   * @param signal - 界面取消信号。
   * @returns 删除结果。
   */
  @Remote
  async removeOwnerRecent(id: string, signal: AbortSignal): Promise<{ removed: boolean }> {
    const combined = this.ownerControl(signal)
    return { removed: await this.store.removeRecentNote(id, combined) }
  }

  /**
   * 全局人类管理页撤回单条近期要点的跨会话共享，将其收敛回原会话。
   * @param id - 近期要点身份。
   * @param signal - 界面取消信号。
   * @returns 更新后的共享状态。
   */
  @Remote
  async unshareOwnerRecent(id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }> {
    const combined = this.ownerControl(signal)
    const updated = await this.store.unshareRecentNote(id, combined)
    return { id: updated.id, sharing: 'session' }
  }

  /**
   * 读取顶栏搭子生命胶囊所需的未巩固海马体线索数量、轻提示标记与最近做梦巩固日期。
   * @param sessionId - 可选根会话标识；省略时汇总全局未巩固线索。
   * @param signal - 可选界面请求取消信号。
   * @returns 未巩固线索状态。
   */
  @Remote
  getCueStatus(
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<{ count: number; shouldPrompt: boolean; lastDreamDay?: string }> {
    return ownerReply(() => {
      this.resolveOwnerSignal(signal)
      return this.store.getCueStatus(sessionId)
    })
  }

  /**
   * 在指定主会话立即触发一次海马体记忆巩固提取（手动点击或压缩提示确认）。
   * @param sessionId - 目标存活主会话标识。
   * @param trigger - 触发来源（manual 或 compaction，缺省为 manual）。
   * @param signal - 可选界面请求取消信号。
   * @returns 本次直接生效的记忆回执、转入待确认的草稿列表及可选跳过原因。
   */
  @Remote
  async consolidateNow(
    sessionId: string,
    trigger?: 'manual' | 'compaction',
    signal?: AbortSignal,
  ): Promise<{
    committed: { id: string; text: string; sourceRefs: string[] }[]
    drafts: { id: string; text: string; reason: string }[]
    skippedReason?: string
  }> {
    const combined = this.resolveOwnerSignal(signal)
    const effectiveTrigger = trigger === 'compaction' ? 'compaction' : 'manual'
    const runTrackedConsolidation = (targetId: string, observeFn?: ObserveSessionEvents) => {
      const task = consolidateSessionCues({
        ctx: this.ctx,
        store: this.store,
        sessionId: targetId,
        trigger: effectiveTrigger,
        signal: combined,
        ...(observeFn === undefined ? {} : { observe: observeFn }),
        ...(this.getRecallStrategy === undefined ? {} : { recallStrategy: this.getRecallStrategy() }),
        ...(this.trackBackgroundTask === undefined ? {} : { trackBackgroundTask: this.trackBackgroundTask }),
      })
      return this.trackBackgroundTask === undefined ? task : this.trackBackgroundTask(task)
    }
    const primary = await runTrackedConsolidation(sessionId, this.observe)
    if (isPetEphemeralSession(sessionId.trim()) || combined.aborted) {
      return primary
    }
    const petSessionIds = this.store.listPendingPetSessionIds()
    if (petSessionIds.length === 0) {
      return primary
    }
    const committed = [...primary.committed]
    const drafts = [...primary.drafts]
    let petConsolidatedAny = false
    for (const petSessionId of petSessionIds) {
      if (isSignalAborted(combined)) break
      const petResult = await runTrackedConsolidation(petSessionId)
      if (petResult.committed.length > 0 || petResult.drafts.length > 0) {
        petConsolidatedAny = true
        committed.push(...petResult.committed)
        drafts.push(...petResult.drafts)
      }
    }
    if (petConsolidatedAny) {
      return { committed, drafts }
    }
    return primary
  }

  /**
   * 忽略当前会话或全局的未巩固线索轻提示，直到产生新的对话线索。
   * @param sessionId - 可选目标会话标识。
   * @param signal - 可选界面请求取消信号。
   */
  @Remote
  async dismissCuePrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    const combined = this.resolveOwnerSignal(signal)
    await this.store.dismissCuePrompt(sessionId, combined)
  }

  /**
   * 读取供桌宠与界面消费的近 7 日全局脱敏非敏感摘要。
   * @param _sessionId - 可选会话上下文标识（仅作调用签名兼容）。
   * @param signal - 可选界面请求取消信号。
   * @returns 脱敏短摘列表。
   */
  @Remote
  getPetDigest(_sessionId?: string, signal?: AbortSignal): Promise<readonly MemoryPetDigestItem[]> {
    return ownerReply(() => {
      this.resolveOwnerSignal(signal)
      return this.store.getPetDigest()
    })
  }

  /**
   * 会话侧一等原子挪窝/重新归类/一键升格全局。
   * @param agent - 当前选中的活跃根 Agent。
   * @param id - 目标记忆条目 ID。
   * @param update - 要变更的领域、类别、主题、掌握度、范围或正文。
   * @param signal - 请求取消信号。
   * @returns 更新后的最新记忆条目。
   */
  @Remote
  moveOrPromote(
    agent: Agent,
    id: MemoryId,
    update: {
      readonly domain?: MemoryDomain
      readonly kind?: MemoryKind
      readonly topic?: string
      readonly mastery?: MemoryMastery
      readonly scopeKind?: MemoryScope['kind']
      readonly text?: string
    },
    signal: AbortSignal,
  ): Promise<MemoryRecord> {
    const { combined, view } = this.control(agent, signal)
    const nextScope = update.scopeKind === undefined ? undefined : this.scope(update.scopeKind, view)
    const overlap = this.ctx.get('workspaceRegistry') === undefined
      ? undefined
      : (first: MemoryScope, second: MemoryScope) => this.ownerOverlap(first, second)
    return this.store.moveOrPromote(id, {
      ...(update.domain === undefined ? {} : { domain: update.domain }),
      ...(update.kind === undefined ? {} : { kind: update.kind }),
      ...(update.topic === undefined ? {} : { topic: update.topic }),
      ...(update.mastery === undefined ? {} : { mastery: update.mastery }),
      ...(nextScope === undefined ? {} : { scope: nextScope }),
      ...(update.text === undefined ? {} : { text: update.text }),
    }, view, combined, overlap)
  }

  /**
   * Owner 全局视图原子挪窝/重新归类/一键升格全局。
   * @param id - 目标记忆条目 ID。
   * @param update - 要变更的领域、类别、主题、掌握度、范围或正文。
   * @param signal - 请求取消信号。
   * @returns 更新后的最新记忆条目。
   */
  @Remote
  moveOrPromoteOwner(
    id: MemoryId,
    update: {
      readonly domain?: MemoryDomain
      readonly kind?: MemoryKind
      readonly topic?: string
      readonly mastery?: MemoryMastery
      readonly scope?: MemoryScope
      readonly text?: string
    },
    signal: AbortSignal,
  ): Promise<MemoryRecord> {
    const combined = this.ownerControl(signal)
    return this.store.moveOrPromote(id, update, undefined, combined, (first, second) => this.ownerOverlap(first, second))
  }

  /**
   * 会话侧推进学习域 FSRS-6 复测打分（1=Again 2=Hard 3=Good 4=Easy）。
   * @param agent - 当前选中的活跃根 Agent。
   * @param id - 目标学习记忆条目 ID。
   * @param rating - FSRS-6 复测等级（1 到 4）。
   * @param signal - 请求取消信号。
   * @returns 更新后的记录以及是否晋升为已掌握。
   */
  @Remote
  recordStudyReview(
    agent: Agent,
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    signal: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    const { combined, view } = this.control(agent, signal)
    return this.store.recordStudyReview(id, rating, view, combined)
  }

  /**
   * Owner 全局视图推进学习域 FSRS-6 复测打分。
   * @param id - 目标学习记忆条目 ID。
   * @param rating - FSRS-6 复测等级（1 到 4）。
   * @param signal - 请求取消信号。
   * @returns 更新后的记录以及是否晋升为已掌握。
   */
  @Remote
  recordOwnerStudyReview(
    id: MemoryId,
    rating: 1 | 2 | 3 | 4,
    signal: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    const combined = this.ownerControl(signal)
    return this.store.recordStudyReview(id, rating, undefined, combined)
  }

  /**
   * 列出当前视图下到期的 FSRS-6 学习复测队列。
   * @param agent - 当前选中的活跃根 Agent。
   * @param limit - 最多返回的复测条目数，默认 10。
   * @param signal - 请求取消信号。
   * @returns 按紧急度排序的到期学习条目列表。
   */
  @Remote
  listDueStudyReviews(
    agent: Agent,
    limit: number | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly urgency: number }[]> {
    const { view } = this.control(agent, signal)
    return Promise.resolve(this.store.listDueStudyReviews(view, limit ?? 10))
  }

  /**
   * Owner 全局视角列出所有已到期或濒临遗忘的学习复习条目。
   * @param limit - 最多返回的复习条目数，默认 10。
   * @param signal - 请求取消信号。
   * @returns 按紧急度排序的到期学习条目列表。
   */
  @Remote
  listOwnerDueStudyReviews(
    limit: number | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly urgency: number }[]> {
    this.ownerControl(signal)
    return Promise.resolve(this.store.listDueStudyReviews(undefined, limit ?? 10))
  }

  /**
   * 按事务 ID 或出错版本 ID 执行前向版本级因果闭包外科回滚。
   * @param agent - 当前选中的活跃根 Agent。
   * @param targetTxIdOrRecordId - 目标事务 ID 或被污染的记忆版本 ID。
   * @param signal - 请求取消信号。
   * @returns 恢复记录、受污染 ID 与待复核 ID 汇总。
   */
  @Remote
  rollbackCausalClosure(
    agent: Agent,
    targetTxIdOrRecordId: string,
    signal: AbortSignal,
  ): Promise<{
    readonly restored: MemoryRecord[]
    readonly contaminatedIds: readonly MemoryId[]
    readonly needsReverifyIds: readonly MemoryId[]
  }> {
    const { combined, view } = this.control(agent, signal)
    return this.store.rollbackCausalClosure(targetTxIdOrRecordId, view, combined)
  }

  /**
   * Owner 全局视图按事务 ID 或出错版本 ID 执行因果闭包回滚。
   * @param targetTxIdOrRecordId - 目标事务 ID 或被污染的记忆版本 ID。
   * @param signal - 请求取消信号。
   * @returns 恢复记录、受污染 ID 与待复核 ID 汇总。
   */
  @Remote
  rollbackOwnerCausalClosure(
    targetTxIdOrRecordId: string,
    signal: AbortSignal,
  ): Promise<{
    readonly restored: MemoryRecord[]
    readonly contaminatedIds: readonly MemoryId[]
    readonly needsReverifyIds: readonly MemoryId[]
  }> {
    const combined = this.ownerControl(signal)
    return this.store.rollbackCausalClosure(targetTxIdOrRecordId, undefined, combined)
  }

  /**
   * 扫描本地 `files/cards/*.md` 的外部编辑器修改（返回只读 Diff 与批量删除熔断状态）。
   * @param signal - 请求取消信号。
   * @returns 本地卡片扫描差异报告。
   */
  @Remote
  scanLocalCardEdits(signal: AbortSignal): Promise<MemoryCardScanReport> {
    this.ownerControl(signal)
    return this.store.scanLocalCardEdits()
  }

  /**
   * 提交用户确认后的本地 Markdown 卡片修改。
   * @param diffs - 用户审阅确认的卡片差异集合。
   * @param signal - 请求取消信号。
   * @returns 实际更新、删除与跳过条数统计。
   */
  @Remote
  commitLocalCardEdits(
    diffs: MemoryCardEditDiff[],
    signal: AbortSignal,
  ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }> {
    const combined = this.ownerControl(signal)
    return this.store.commitLocalCardEdits(diffs, combined, (first, second) => this.ownerOverlap(first, second))
  }

  /**
   * 读取当前根会话待确认的新整理记忆建议数量与脱敏预览。
   * @param agent - 当前选中的活跃根 Agent。
   * @param signal - 请求取消信号。
   * @returns 待处理数量与前 6 条预览文本。
   */
  @Remote
  listPendingSubagentProposals(
    agent: Agent,
    signal: AbortSignal,
  ): Promise<{ readonly count: number; readonly previews: readonly { readonly id: string; readonly text: string }[] }> {
    this.control(agent, signal)
    const pending = this.store.listPendingSubagentProposals(agent.session.id)
    const previews: { readonly id: string; readonly text: string }[] = []
    for (const row of pending.slice(0, 6)) {
      let text = ''
      try {
        const parsed: unknown = JSON.parse(row.payloadJson)
        if (isPlainRecord(parsed) && typeof parsed['text'] === 'string') {
          text = parsed['text'].replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 120)
        }
      } catch {
        text = ''
      }
      previews.push({ id: row.proposalId, text })
    }
    return Promise.resolve({ count: pending.length, previews })
  }

  /**
   * 忽略当前根会话待处理的记忆建议，不再弹出确认条。
   * @param agent - 当前选中的活跃根 Agent。
   * @param signal - 请求取消信号。
   * @returns 本次忽略的条目数量。
   */
  @Remote
  dismissSubagentProposals(
    agent: Agent,
    signal: AbortSignal,
  ): Promise<{ readonly dismissed: number }> {
    this.control(agent, signal)
    return Promise.resolve({ dismissed: this.store.dismissSubagentProposals(agent.session.id) })
  }

  /**
   * 手动结算当前根会话待处理的子代理提案箱 Outbox。
   * @param agent - 当前选中的活跃根 Agent。
   * @param signal - 请求取消信号。
   * @returns 已提交条目、留存草稿与放弃计数的结算结果。
   */
  @Remote
  settleSubagentProposals(
    agent: Agent,
    signal: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const { combined, view } = this.control(agent, signal)
    return this.store.settleSubagentProposals(agent.session.id, view, combined)
  }

  /**
   * 桥接交互实验台 `avenlo/explain-reaction`（顿悟 aha / 困惑 confused）进入学习记忆与 FSRS-6 曲线。
   * @param agent - 当前选中的活跃根 Agent。
   * @param payload - 交互讲解反馈事件类型、主题、标题与补充细节。
   * @param signal - 请求取消信号。
   * @returns 更新的记忆条目 ID（如有）及是否转为待审草稿标记。
   */
  @Remote
  async recordExplainReaction(
    agent: Agent,
    payload: { readonly kind: 'aha' | 'confused'; readonly topic?: string; readonly title?: string; readonly detail?: string },
    signal: AbortSignal,
  ): Promise<{ readonly updatedRecordId?: MemoryId; readonly queuedCue: boolean }> {
    const { combined, view } = this.control(agent, signal)
    const label = (payload.title ?? payload.topic ?? '').trim()
    if (label.length === 0) return { queuedCue: false }
    const labelLower = label.toLocaleLowerCase()
    const existing = this.store.listApproved(view).find(
      row => row.domain === 'study'
        && (row.topic?.toLocaleLowerCase() === labelLower
          || (labelLower.length >= 3 && row.text.toLocaleLowerCase().includes(labelLower))),
    )
    if (existing !== undefined) {
      await this.store.recordStudyReview(existing.id, payload.kind === 'aha' ? 3 : 1, view, combined)
      return { updatedRecordId: existing.id, queuedCue: false }
    }
    const text = payload.kind === 'aha'
      ? `已初步理解 ${label}${payload.detail ? `（${payload.detail.slice(0, 60)}）` : ''}，待后续间隔复测巩固`
      : `对 ${label} 存在薄弱理解或卡点${payload.detail ? `（${payload.detail.slice(0, 60)}）` : ''}`
    const written = await this.store.remember({
      category: 'user_fact',
      text,
      scope: { kind: 'global' },
      domain: 'study',
      kind: payload.kind === 'confused' ? 'weak_concept' : 'template',
      topic: label.slice(0, 48),
      mastery: payload.kind === 'confused' ? 'weak' : 'reviewing',
      trustTier: 'T0_OWNER',
      source: {
        kind: 'owner-ui',
        operationId: randomUUID(),
        detail: payload.kind === 'aha' ? '交互实验台顿悟反馈' : '交互实验台困惑反馈',
        nature: 'reported',
      },
    }, view, combined, { confirmed: true, approval: 'explain-reaction' })
    return {
      ...(written.record?.id === undefined ? {} : { updatedRecordId: written.record.id }),
      queuedCue: written.state === 'draft',
    }
  }

  /**
   * 手动触发后台向量索引预热（供设置页一键预热或配置变更后执行）。
   * @param signal - 请求取消信号。
   * @returns 预热条数与是否跳过的状态。
   */
  @Remote
  warmVectors(signal: AbortSignal): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    const combined = this.ownerControl(signal)
    return this.store.warmVectorsAsync(combined, 32)
  }

  /**
   * 会话侧只读记忆健康与抗腐化审计（零模型调用，仅审计当前会话可见范围）。
   * @param agent - 当前选中的活跃根 Agent。
   * @param signal - 请求取消信号。
   * @returns 当前会话可见范围的记忆健康审计报告。
   */
  @Remote
  async inspectHealth(agent: Agent, signal: AbortSignal): Promise<MemoryHealthReport> {
    const { combined, view } = this.control(agent, signal)
    await this.store.syncIfStaleOnDisk({ readOnly: true }).catch(() => false)
    combined.throwIfAborted()
    return this.store.inspectHealth(view)
  }

  /**
   * Owner 全局视角只读记忆健康与抗腐化审计（零模型调用，覆盖全库范围）。
   * @param signal - 请求取消信号。
   * @returns 全库记忆健康审计报告。
   */
  @Remote
  async inspectOwnerHealth(signal: AbortSignal): Promise<MemoryHealthReport> {
    const combined = this.ownerControl(signal)
    await this.store.syncIfStaleOnDisk({ readOnly: true }).catch(() => false)
    combined.throwIfAborted()
    return this.store.inspectHealth()
  }

  /**
   * 会话侧执行 Auto-Dream 2.0 安全维护：为重复聚类幂等暂存人工可审阅合并草稿，绝不静默删改记忆。
   * @param agent - 当前选中的活跃根 Agent。
   * @param signal - 请求取消信号。
   * @returns 实时健康报告、本次新暂存合并草稿与幂等跳过计数。
   */
  @Remote
  async runDreamHygiene(agent: Agent, signal: AbortSignal): Promise<MemoryDreamHygieneResult> {
    const { combined, view } = this.control(agent, signal)
    await this.store.syncIfStaleOnDisk().catch(() => false)
    combined.throwIfAborted()
    return this.store.runDreamHygiene({ view, signal: combined })
  }

  /**
   * Owner 全局视角执行 Auto-Dream 2.0 安全维护：为全库重复聚类幂等暂存人工可审阅合并草稿。
   * @param signal - 请求取消信号。
   * @returns 实时健康报告、本次新暂存合并草稿与幂等跳过计数。
   */
  @Remote
  async runOwnerDreamHygiene(signal: AbortSignal): Promise<MemoryDreamHygieneResult> {
    const combined = this.ownerControl(signal)
    await this.store.syncIfStaleOnDisk().catch(() => false)
    combined.throwIfAborted()
    return this.store.runDreamHygiene({ signal: combined })
  }

  /**
   * 读取当前根会话的临时记忆滤镜模式与单条忽略清单（纯内存，不落盘）。
   * @param agent - 当前选中的活跃根 Agent。
   * @param signal - 请求取消信号。
   * @returns 当前会话的临时记忆策略。
   */
  @Remote
  getSessionPolicy(agent: Agent, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    const { view } = this.control(agent, signal)
    return Promise.resolve(this.store.getSessionPolicy(view.sessionId))
  }

  /**
   * 切换当前根会话的临时记忆滤镜模式（`'full'` 懂我 / `'workspace'` 仅本项目 / `'incognito'` 无痕）。
   * @param agent - 当前选中的活跃根 Agent。
   * @param lens - 目标记忆滤镜模式。
   * @param signal - 请求取消信号。
   * @returns 更新后的会话临时记忆策略。
   */
  @Remote
  setSessionLens(agent: Agent, lens: SessionMemoryLens, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    const { view } = this.control(agent, signal)
    return Promise.resolve(this.store.setSessionLens(view.sessionId, lens))
  }

  /**
   * 仅在当前会话临时忽略指定记忆条目（不删除或修改长期记忆库真源）。
   * @param agent - 当前选中的活跃根 Agent。
   * @param id - 需要本会话临时忽略的记忆 ID。
   * @param signal - 请求取消信号。
   * @returns 更新后的会话临时记忆策略。
   */
  @Remote
  muteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    const { view } = this.control(agent, signal)
    return Promise.resolve(this.store.muteRecordForSession(view.sessionId, id))
  }

  /**
   * 恢复当前会话中被临时忽略的指定记忆条目。
   * @param agent - 当前选中的活跃根 Agent。
   * @param id - 需要恢复的记忆 ID。
   * @param signal - 请求取消信号。
   * @returns 更新后的会话临时记忆策略。
   */
  @Remote
  unmuteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    const { view } = this.control(agent, signal)
    return Promise.resolve(this.store.unmuteRecordForSession(view.sessionId, id))
  }
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

function consolidateSessionCues(
  options: Parameters<typeof consolidateCues>[0],
): Promise<MemoryConsolidateResult> {
  return consolidateCues(options)
}

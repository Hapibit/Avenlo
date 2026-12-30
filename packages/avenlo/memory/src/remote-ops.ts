/** 记忆远端适配器复用的巩固提取提示词、源片段核验与三合一巩固流程辅助。 */
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import {
  decodeStrictBatchDecisions,
  type BatchSourceEvidence,
  type StrictDecisionCandidate,
} from './decision-decoder.ts'
import { errorMessage, isPlainRecord, pickDefined } from './internal-helpers.ts'
import {
  advanceWriteGateSnapshotRev, buildTargetScopedWriteGate, captureStoreWriteGateSnapshot,
  refreshBatchSnapshotAfterAsyncStep, verifyStoreWriteGateBeforeAsyncCommit, WriteGateStaleError, type WriteGateSnapshot,
} from './write-gate.ts'
import { tryBackgroundText } from './remote-background-text.ts'
import type { ConsolidationLeaseReceipt } from './runtime-db.ts'
import { createInitialBeliefState } from './belief-engine.ts'
import { readVerifiedUserEventText } from './tools.ts'
import type { MemoryStore } from './store.ts'
import { sameExactScope } from './memory-governance.ts'
import { planConsolidationCandidateGate, requiresConsolidationConflictDraft } from './memory-governance-ops.ts'
import type {
  MemoryConsolidateResult, MemoryConsolidateTrigger, MemoryDomain, MemoryDraft, MemoryDreamHygieneResult, MemoryId,
  MemoryKind, MemoryProposal, MemoryRecallStrategy, MemoryScope, MemoryView,
} from './types.ts'
import { normalizeFactSlotKey } from './fsrs.ts'
import { enrichMemoryCardsWithModel } from './llm-index.ts'
import { memoryView } from './workspace.ts'
import { listLiveRootAgents } from './subagent-bridge.ts'
import { inferMemoryMetadata, PROMISE_DEFAULT_TTL_MS } from './confirmation-policy.ts'
import {
  needsSensitiveConfirmation, defaultScope, defaultScopeKind, isExplicitPromiseText, isTemporaryMemory, refuseSecrets,
} from './evolution.ts'
import { classifyToolCollaborationCue, isPetEphemeralSession, voiceOriginSessionId } from './cues.ts'
import {
  denialTargetsCandidate, hasSameLanguageZeroOverlap, matchesMultiTurnWrite, passesSemanticSafetyGate, refuseDeniedWrite,
} from './authority.ts'
import { isKbEchoForSession } from './procedural-skill-lifecycle.ts'
import { memoryId } from './durable.ts'

function extractConsolidationSlotKeys(
  texts: readonly string[],
  options?: { readonly domain?: MemoryDomain; readonly kind?: MemoryKind; readonly slotKey?: string },
): string[] {
  const slots = new Set<string>()
  if (options?.slotKey !== undefined && options.slotKey.trim().length > 0) {
    const normalizedExplicit = normalizeFactSlotKey(texts[0] ?? '', options)
    if (normalizedExplicit !== undefined) slots.add(normalizedExplicit)
  }
  for (const text of texts) {
    const normalized = normalizeFactSlotKey(text, pickDefined({ domain: options?.domain, kind: options?.kind }))
    if (normalized !== undefined) slots.add(normalized)
  }
  return [...slots]
}

function isCompanionSilentService(value: unknown): value is { silent(): boolean } {
  return isPlainRecord(value) && typeof value['silent'] === 'function'
}

/** 巩固 prompt 最大字符上限，避免后台整理输入过大。 */
const MAX_CONSOLIDATE_PROMPT_CHARS = 7_600

/** 后台记忆整理建议请求指令文本。 */
export const MEMORY_REVIEW_INSTRUCTION = '请检查下面这些当前会话可见的长期记忆，找出重复、可以合并或已经过时的条目。' +
  '只提出候选建议，不要编造用户事实，也不要要求删除用户没有明确要求删除的内容。' +
  '每条不超过 60 字，最多 5 条，按“- 建议：…”输出；没有需要整理的条目就输出“- 无”。'

/** 会话记忆巩固提取器的系统级指令文本。 */
export const CONSOLIDATE_INSTRUCTION = [
  '你是海马体记忆巩固提取器。请根据下面给出的当前会话真实用户原话片段，宁缺毋滥，提取 0 到 5 条值得长期或阶段性记住的候选记忆（没有高价值长期信息则直接输出 []）。',
  '严格要求：',
  '1. 只输出合法 JSON 数组，不要输出解释文字。每项格式：{"category":"user_fact"|"shared_experience","text":"简洁陈述句（<=80字）",'
    + '"seqs":[整数序号],"quote":"可选逐字原文摘录","scope":"global"|"workspace"|"session","topic":"可选简短主题标签",'
    + '"replaces":"可选旧记忆ID","merge":["可选至少两个待合并旧记忆ID"],"evolutionIntent":"change"|"correct",'
    + '"subject":"可选主体","attribute":"可选属性","condition":"可选条件","sourceIds":["可选批内源ID"],"targetIds":["可选批内目标ID"]}。',
  '2. 一切以用户真实原话为准：严禁编造原话未出现的技术名词或专有实体，若提供 quote 必须逐字取自下方 [seq=N] 原文，严禁反转否定极性（如“不吃/讨厌”绝不可写成肯定），严禁将搭子自身的模拟日程、虚拟小屋活动、模拟日记、一次性操作指令、普通问答、角色扮演台词或任何密钥/密码/证件号提取为用户事实或共同经历。',
  '3. 冲突覆盖与冗余合并优先以用户最新表述为准：若候选是对下方已有长期记忆的更正、偏好反转或状态更新，必须填写真实 replaces ID 替换旧记忆，并可通过 evolutionIntent 区分事实变化（"change"）与纠错失效（"correct"）；'
    + '若下方存在两条及以上高度重叠的碎片旧记忆可归并为一条更精炼的陈述，可填写 merge 数组（至少 2 个真实旧记忆 ID，且不可与 replaces 同时使用），避免新旧冲突、同槽位重复互斥写入或冗余碎片并存；'
    + '每条 seqs/sourceIds/targetIds 必须仅引用下方本批真实出现的标识。',
].join('\n')

/** 桌宠自由聊全局记忆巩固提取器的系统级指令文本。 */
export const PET_CONSOLIDATE_INSTRUCTION = [
  '你是海马体记忆巩固提取器。请根据下面给出的桌宠自由聊（avenlo-pet）真实用户原话片段，宁缺毋滥，提取 0 到 5 条值得长期或阶段性记住的候选记忆（没有高价值长期信息则直接输出 []）。',
  '严格要求：',
  '1. 只输出合法 JSON 数组，不要输出解释文字。每项格式：{"category":"user_fact"|"shared_experience","text":"简洁陈述句（<=80字）",'
    + '"seqs":[整数序号],"quote":"可选逐字原文摘录","scope":"global","topic":"可选简短主题标签",'
    + '"replaces":"可选旧记忆ID","merge":["可选至少两个待合并旧记忆ID"],"evolutionIntent":"change"|"correct",'
    + '"subject":"可选主体","attribute":"可选属性","condition":"可选条件","sourceIds":["可选批内源ID"],"targetIds":["可选批内目标ID"]}。',
  '2. 桌宠自由聊不属于任何主会话或工作区，严禁输出 "scope":"session" 或 "scope":"workspace"（必须统一使用 "scope":"global"），一次性临时琐事请直接忽略不要提取。',
  '3. 一切以用户真实原话为准：严禁编造原话未出现的技术名词或专有实体，若提供 quote 必须逐字取自下方 [seq=N] 原文，严禁反转否定极性（如“不吃/讨厌”绝不可写成肯定），严禁将搭子自身的模拟日程、虚拟小屋活动、模拟日记、一次性操作指令、普通问答、角色扮演台词或任何密钥/密码/证件号提取为用户事实或共同经历。',
  '4. 冲突覆盖与冗余合并优先以用户最新表述为准：若候选是对下方已有长期记忆的更正、偏好反转或状态更新，必须填写真实 replaces ID 替换旧记忆；'
    + '若下方存在两条及以上高度重叠的碎片旧记忆可归并为一条更精炼的陈述，可填写 merge 数组（至少 2 个真实旧记忆 ID，且不可与 replaces 同时使用），避免新旧冲突、同槽位重复互斥写入或冗余碎片并存；'
    + '每条 seqs/sourceIds/targetIds 必须引用下方真实出现的 [seq=N] 或记忆 ID。',
].join('\n')

function toHygieneSummary(hygiene: MemoryDreamHygieneResult): NonNullable<MemoryConsolidateResult['hygieneSummary']> {
  const flakyIds = hygiene.flakyProceduralIds
  const hasFlaky = flakyIds !== undefined && flakyIds.length > 0
  return {
    score: hygiene.report.score,
    stagedMergeDrafts: hygiene.stagedDrafts.length,
    duplicateClusters: hygiene.report.summary.duplicateClusterCount,
    contradictions: hygiene.report.summary.contradictionCount,
    attentionItems: hygiene.report.summary.attentionCount,
    ...pickDefined({
      flakyProceduralCount: hasFlaky ? flakyIds.length : undefined,
      flakyProceduralIds: hasFlaky ? flakyIds : undefined,
    }),
  }
}

/** 远端巩固提取器返回的单条结构化候选记忆。 */
export type ExtractedConsolidationCandidate = StrictDecisionCandidate

const localDayString = (now = Date.now()): string => new Date(now).toLocaleDateString('en-CA')

/** 读取中止信号的当前状态。 */
export function isSignalAborted(signal: AbortSignal): boolean { return signal.aborted }

/**
 * 从巩固模型原始输出中提取并校验结构化候选记忆 JSON 数组，拦截伪造引文、越批 ID 与同槽冲突写入。
 * @param rawText - 远端模型返回的原始文本（允许包含 Markdown 代码围栏）。
 * @param batchContext - 可选当前批内源片段、允许源 ID 与允许目标 ID 白名单约束。
 * @returns 解析状态标记与清洗校验后的候选记忆列表。
 */
export function parseConsolidatedCandidates(
  rawText: string,
  batchContext?: {
    readonly sources?: readonly BatchSourceEvidence[]
    readonly allowedSourceIds?: ReadonlySet<string>
    readonly allowedTargetIds?: ReadonlySet<string>
    readonly allowedSeqs?: ReadonlySet<number>
  },
): {
  readonly ok: boolean
  readonly candidates: ExtractedConsolidationCandidate[]
} {
  const decoded = decodeStrictBatchDecisions(rawText, batchContext)
  return {
    ok: decoded.ok,
    candidates: [...decoded.accepted],
  }
}

const readOwnUserTextFromEvent = (ctx: Context, agent: Agent, event: SessionEvent): string | undefined =>
  agent.session.isOwnSeq(event.seq)
    ? readVerifiedUserEventText(ctx, agent.session.id, event, { rejectCompanionPrefix: true })
    : undefined

function passesPolicy(fn: () => void, ctx: Context, label: string): boolean {
  try {
    fn()
    return true
  } catch (error) {
    if (error instanceof TypeError || error instanceof ReferenceError) {
      ctx.logger.warn(`memory: unexpected ${label} error: %s`, error)
    }
    return false
  }
}

/** 巩固流程观测会话事件流的可选适配器签名。 */
export type ObserveSessionEvents = (
  id: SessionId,
  signal: AbortSignal,
) => Promise<{ events: readonly SessionEvent[]; [Symbol.dispose](): void }>

const CONSOLIDATE_DETAIL_LABELS: Readonly<Record<MemoryConsolidateTrigger, string>> = {
  dream: '睡前海马体记忆巩固',
  compaction: '长对话压缩记忆巩固',
  manual: '手动海马体记忆巩固',
}

async function runDreamHygieneSafely(
  store: MemoryStore,
  view: MemoryView,
  lease: ConsolidationLeaseReceipt,
  signal: AbortSignal,
  assertLeaseValid: () => void,
  maxDrafts: number,
): Promise<{ readonly expired: true } | { readonly expired: false; readonly hygiene: MemoryDreamHygieneResult }> {
  try {
    const hygiene = await store.runDreamHygiene({ view, signal, maxDrafts, beforeCommit: assertLeaseValid })
    return store.getRuntimeDb().isConsolidationLeaseValid(lease) ? { expired: false, hygiene } : { expired: true }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Error && error.message.includes('consolidation lease expired')) return { expired: true }
    throw error
  }
}

async function collectConsolidationSources(params: {
  readonly ctx: Context
  readonly agent: Agent
  readonly store: MemoryStore
  readonly targetSessionId: SessionId
  readonly isPetSession: boolean
  readonly unconsolidated: ReturnType<MemoryStore['listUnconsolidatedCues']>
  readonly signal: AbortSignal
  readonly observe?: ObserveSessionEvents | undefined
}) {
  const { ctx, agent, store, targetSessionId, isPetSession, unconsolidated, signal, observe } = params
  const sourceTextBySeq = new Map<number, string>()
  const orderedUserEvents: { seq: number; text: string }[] = []
  const toolDerivedSeqs = new Set<number>()
  const blockedSecretCueIds: string[] = []
  const blockedDeniedCues: { id: string; seq: number }[] = []

  if (isPetSession) {
    for (const cue of [...unconsolidated].sort((a, b) => a.seq - b.seq)) {
      if (!passesPolicy(() => { refuseDeniedWrite(cue.snippet) }, ctx, 'refuseDeniedWrite')) {
        blockedDeniedCues.push({ id: cue.id, seq: cue.seq })
        orderedUserEvents.push({ seq: cue.seq, text: cue.snippet })
        continue
      }
      if (!passesPolicy(() => { refuseSecrets(cue.snippet) }, ctx, 'refuseSecrets')) {
        blockedSecretCueIds.push(cue.id)
        continue
      }
      if (isKbEchoForSession(ctx, String(targetSessionId), cue.snippet)) {
        blockedSecretCueIds.push(cue.id)
        continue
      }
      sourceTextBySeq.set(cue.seq, cue.snippet)
      orderedUserEvents.push({ seq: cue.seq, text: cue.snippet })
    }
  } else {
    let events: readonly SessionEvent[]
    if (observe !== undefined) {
      using observed = await observe(targetSessionId, signal)
      events = [...observed.events]
    } else {
      const query = ctx.get('sessionQuery')
      if (query === undefined) return { skippedReason: 'session-query-unavailable' as const }
      using observed = await query.observeSession(targetSessionId, { signal, projectionMode: 'none' })
      events = [...await observed.data.readEvents()]
    }
    const cueBySeq = new Map(unconsolidated.map(cue => [cue.seq, cue.id] as const))
    for (const event of events) {
      if (event.type === 'user/message') {
        const userText = readOwnUserTextFromEvent(ctx, agent, event)
        if (userText === undefined) continue
        orderedUserEvents.push({ seq: event.seq, text: userText })
        if (!passesPolicy(() => { refuseDeniedWrite(userText) }, ctx, 'refuseDeniedWrite')) {
          const cid = cueBySeq.get(event.seq); if (cid !== undefined) blockedDeniedCues.push({ id: cid, seq: event.seq }); continue
        }
        if (!passesPolicy(() => { refuseSecrets(userText) }, ctx, 'refuseSecrets')) {
          const cid = cueBySeq.get(event.seq); if (cid !== undefined) blockedSecretCueIds.push(cid); continue
        }
        if (isKbEchoForSession(ctx, String(targetSessionId), userText)) {
          const cid = cueBySeq.get(event.seq); if (cid !== undefined) blockedSecretCueIds.push(cid); continue
        }
        sourceTextBySeq.set(event.seq, userText)
      } else if ((event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') && agent.session.isOwnSeq(event.seq)) {
        const toolCue = classifyToolCollaborationCue(event.data.name, event.data.arguments)
        if (toolCue === undefined || !passesPolicy(() => { refuseSecrets(toolCue.snippet) }, ctx, 'refuseSecrets')) continue
        sourceTextBySeq.set(event.seq, toolCue.snippet); toolDerivedSeqs.add(event.seq)
      }
    }
    orderedUserEvents.sort((a, b) => a.seq - b.seq)
  }

  const cueSeqSet = new Set(unconsolidated.map(cue => cue.seq))
  const sourceEntries = [...sourceTextBySeq.entries()]
    .filter(([seq]) => cueSeqSet.has(seq) && !store.isCueSeqSuppressed(targetSessionId, seq))
    .sort(([a], [b]) => a - b)
    .map(([seq, text]) => ({ seq, text }))
  return { sourceEntries, sourceTextBySeq, orderedUserEvents, toolDerivedSeqs, blockedSecretCueIds, blockedDeniedCues }
}

function resolveConsolidationScope(
  candidateScope: ExtractedConsolidationCandidate['scope'],
  combinedSource: string,
  view: MemoryView,
  isPetSession: boolean,
): MemoryScope {
  if (isPetSession) return { kind: 'global' }
  if (candidateScope === 'global') return { kind: 'global' }
  if (isTemporaryMemory(combinedSource) || candidateScope === 'session') return { kind: 'session', sessionId: view.sessionId }
  if (candidateScope === 'workspace' && view.workspaceId !== undefined) return { kind: 'workspace', workspaceId: view.workspaceId }
  return defaultScope(combinedSource, view)
}

function resolveConsolidationTargets(
  store: MemoryStore,
  candidate: ExtractedConsolidationCandidate,
  view: MemoryView,
): { readonly explicitReplaces?: MemoryId; readonly explicitMerge?: readonly MemoryId[]; readonly hasInvalidRef: boolean } {
  if (candidate.replaces !== undefined) {
    const id = memoryId(candidate.replaces)
    return store.get(id, view) !== undefined ? { explicitReplaces: id, hasInvalidRef: false } : { hasInvalidRef: true }
  }
  if (candidate.merge !== undefined) {
    const valid = candidate.merge.map(memoryId).filter(id => store.get(id, view) !== undefined)
    return valid.length >= 2 ? { explicitMerge: valid, hasInvalidRef: false } : { hasInvalidRef: true }
  }
  return { hasInvalidRef: false }
}

/** 执行三合一海马体记忆巩固（manual / compaction / dream），高风险或冲突项一律入草稿确认。 */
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
  if (runtimeDb.isClosed()) return { committed: [], drafts: [], skippedReason: 'in-flight' }
  const consolidation = store.getConsolidationRegistry()
  const trimmedSessionId = options.sessionId.trim()
  if (trimmedSessionId.length === 0) return { committed: [], drafts: [], skippedReason: 'missing-session-id' }
  const dreamDay = trigger === 'dream' ? (options.dreamDay ?? localDayString()) : undefined
  if (dreamDay !== undefined && store.getCueStatus(trimmedSessionId).lastDreamDay === dreamDay) {
    return { committed: [], drafts: [], skippedReason: 'already-dreamed-today' }
  }
  if (trigger === 'dream') {
    const companionSvc: unknown = ctx.get('avenloCompanion')
    if (isCompanionSilentService(companionSvc) && companionSvc.silent()) {
      return { committed: [], drafts: [], skippedReason: 'silent' }
    }
    if (ctx.get('avenloVoicePresence')?.hasActiveCall() === true) {
      return { committed: [], drafts: [], skippedReason: 'voice-active' }
    }
  }

  const isPetSession = isPetEphemeralSession(trimmedSessionId)
  const agents = ctx.get('agents')
  const liveRoots = listLiveRootAgents(agents)
  const agent = isPetSession
    ? (liveRoots.find(c => c.status === 'idle' && c.inbox.nextTurn.length + c.inbox.nextStep.length === 0) ?? liveRoots[0])
    : liveRoots.find(candidate => candidate.session.id === trimmedSessionId)
  if (agent === undefined) return { committed: [], drafts: [], skippedReason: 'missing-root-session' }

  const targetSessionId = isPetSession ? SessionId(trimmedSessionId) : agent.session.id
  const voiceOrigin = voiceOriginSessionId(trimmedSessionId)
  const unconsolidated = store.listUnconsolidatedCues(targetSessionId)
  if (trigger === 'manual') consolidation.clearParseFailure(targetSessionId)
  else if (unconsolidated.length > 0 && consolidation.isParseBackedOff(targetSessionId, Date.now())) {
    return { committed: [], drafts: [], skippedReason: 'parse-failed-backoff' }
  }
  if (unconsolidated.length === 0 && trigger !== 'dream') return { committed: [], drafts: [], skippedReason: 'no-unconsolidated-cues' }
  if (agent.status !== 'idle' || agent.inbox.nextTurn.length + agent.inbox.nextStep.length > 0) {
    return { committed: [], drafts: [], skippedReason: 'agent-busy' }
  }
  if (consolidation.isInFlight(targetSessionId)) return { committed: [], drafts: [], skippedReason: 'in-flight' }

  const resolveConsolidationView = (): MemoryView => {
    const baseView: MemoryView = voiceOrigin !== undefined
      ? memoryView(ctx, voiceOrigin) : isPetSession ? { sessionId: targetSessionId } : memoryView(ctx, targetSessionId)
    return store.applySessionPolicyToView(baseView)
  }
  const prelimView = resolveConsolidationView()
  const leaseScopeKey = isPetSession && voiceOrigin === undefined
    ? `pet:${targetSessionId}`
    : prelimView.workspaceId !== undefined ? `workspace:${prelimView.workspaceId}` : `session:${voiceOrigin ?? targetSessionId}`
  const lease = runtimeDb.acquireConsolidationLease(
    leaseScopeKey, `${String(process.pid)}:${targetSessionId}:${randomUUID().slice(0, 8)}`, 60_000,
  )
  if (lease === undefined) return { committed: [], drafts: [], skippedReason: 'in-flight' }

  const assertLeaseValid = () => {
    if (runtimeDb.isClosed() || !runtimeDb.isConsolidationLeaseValid(lease)) throw new Error('memory: consolidation lease expired')
  }
  consolidation.enterFlight(targetSessionId)
  const baseCommitSeq = store.getCommitSeq()
  try {
    if (unconsolidated.length === 0 && trigger === 'dream') {
      await store.syncIfStaleOnDisk({ readOnly: true }).catch((error: unknown) => {
        ctx.logger.debug('memory: pre-dream syncIfStaleOnDisk fallback: %s', error)
        return false
      })
      const res = await runDreamHygieneSafely(store, prelimView, lease, signal, assertLeaseValid, 3)
      if (res.expired) return { committed: [], drafts: [], skippedReason: 'in-flight' }
      const hygieneSummary = toHygieneSummary(res.hygiene)
      if (res.hygiene.stagedDrafts.length === 0) {
        return { committed: [], drafts: [], skippedReason: 'no-unconsolidated-cues', hygieneSummary }
      }
      await store.markCuesConsolidated([], { sessionId: targetSessionId, ...pickDefined({ dreamDay }) }, signal)
      return {
        committed: [],
        drafts: res.hygiene.stagedDrafts.map(d => ({ id: d.id, text: d.text, reason: 'dream-hygiene' })),
        hygieneSummary,
      }
    }

    const collected = await collectConsolidationSources({
      ctx, agent, store, targetSessionId, isPetSession, unconsolidated, signal, observe: options.observe,
    })
    if ('skippedReason' in collected) return { committed: [], drafts: [], skippedReason: collected.skippedReason }
    const { sourceEntries, sourceTextBySeq, orderedUserEvents, toolDerivedSeqs, blockedSecretCueIds, blockedDeniedCues } = collected
    if (sourceEntries.length === 0) {
      await store.markCuesConsolidated(unconsolidated.map(c => c.id), { sessionId: targetSessionId, ...pickDefined({ dreamDay }) }, signal)
      return { committed: [], drafts: [], skippedReason: 'no-verified-user-sources' }
    }

    const view = resolveConsolidationView()
    const promptEntries = sourceEntries.slice(-24)
    const keptExistingRecords = store.listConsolidationContext(view, promptEntries.map(entry => entry.text), 50)
    const keptExistingLines = keptExistingRecords
      .map(row => `- [id=${row.id}] [${row.category}] ${row.text.slice(0, 100)}`)
    const systemInstruction = isPetSession ? PET_CONSOLIDATE_INSTRUCTION : CONSOLIDATE_INSTRUCTION
    const buildUserPrompt = (existingSubset: readonly string[], cueSubset: readonly { seq: number; text: string }[]) => [
      '当前可见已有长期记忆（供去重、replaces 与 merge 参考）：', existingSubset.join('\n') || '（空）',
      '', isPetSession ? '本会话（avenlo-pet 桌宠自由聊）待巩固已核验用户线索片段：' : '本会话待巩固真实用户原话片段：',
      cueSubset.map(entry => `[seq=${String(entry.seq)}] ${entry.text.replace(/\s+/gu, ' ').slice(0, 220)}`).join('\n'),
    ].join('\n')

    const minExistingFloor = Math.min(12, keptExistingLines.length), hardExistingFloor = Math.min(6, keptExistingLines.length)
    let userPrompt = buildUserPrompt(keptExistingLines, promptEntries)
    const trimPrompt = (cond: () => boolean, shrink: () => unknown) => {
      while (systemInstruction.length + userPrompt.length > MAX_CONSOLIDATE_PROMPT_CHARS && cond()) {
        shrink()
        userPrompt = buildUserPrompt(keptExistingLines, promptEntries)
      }
    }
    trimPrompt(() => keptExistingLines.length > minExistingFloor, () => keptExistingLines.pop())
    trimPrompt(() => promptEntries.length > 1, () => promptEntries.shift())
    trimPrompt(() => keptExistingLines.length > hardExistingFloor, () => keptExistingLines.pop())

    const promptSeqSet = new Set(promptEntries.map(entry => entry.seq))
    const minPromptSeq = promptEntries[0]?.seq ?? Number.POSITIVE_INFINITY
    const consumableDeniedIds = blockedDeniedCues
      .filter(cue => cue.seq >= minPromptSeq || !sourceEntries.some(entry => entry.seq < cue.seq && !promptSeqSet.has(entry.seq)))
      .map(cue => cue.id)
    const consolidatedCueIds = [...new Set([
      ...unconsolidated.filter(cue => promptSeqSet.has(cue.seq)).map(cue => cue.id),
      ...blockedSecretCueIds, ...consumableDeniedIds,
    ])]

    const storeDirectory = dirname(runtimeDb.getDbPath())
    let activeSnapshot = store.listApproved(view)
    let batchGate = buildTargetScopedWriteGate(captureStoreWriteGateSnapshot(store), activeSnapshot, [])
    const rawResponse = await tryBackgroundText(ctx, agent, userPrompt, signal, {
      store,
      storeDirectory,
      system: systemInstruction,
      purpose: isPetSession ? 'consolidate-pet' : 'consolidate',
    })
    if (rawResponse === undefined) return { committed: [], drafts: [], skippedReason: 'llm-failed' }
    if (runtimeDb.isClosed() || !runtimeDb.isConsolidationLeaseValid(lease)) return { committed: [], drafts: [], skippedReason: 'in-flight' }
    const preCommitGate = verifyStoreWriteGateBeforeAsyncCommit(store, batchGate)
    if (!preCommitGate.ok) return { committed: [], drafts: [], skippedReason: 'stale-write-gate' }
    ;({ activeSnapshot, batchGate } = refreshBatchSnapshotAfterAsyncStep({ store, view, batchGate, preStepSnapshot: activeSnapshot }))
    let slotBaselineSnapshot = activeSnapshot
    const allowedTargetIds = new Set(keptExistingRecords.slice(0, keptExistingLines.length).map(row => String(row.id)))
    const batchCues = unconsolidated.filter(cue => promptSeqSet.has(cue.seq))
    const batchSources: BatchSourceEvidence[] = [
      ...promptEntries.map(entry => ({ id: `${targetSessionId}#${String(entry.seq)}`, seq: entry.seq, text: entry.text })),
      ...promptEntries.map(entry => ({ id: String(entry.seq), seq: entry.seq, text: entry.text })),
      ...batchCues.flatMap((cue) => {
        const text = sourceTextBySeq.get(cue.seq)
        return text === undefined ? [] : [{ id: cue.id, seq: cue.seq, text }]
      }),
    ]
    const allowedSourceIds = new Set<string>([
      ...promptEntries.map(entry => String(entry.seq)),
      ...promptEntries.map(entry => `${targetSessionId}#${String(entry.seq)}`),
      ...batchCues.map(cue => cue.id),
    ])
    const decodedBatch = decodeStrictBatchDecisions(rawResponse, {
      sources: batchSources,
      allowedSourceIds,
      allowedTargetIds,
      allowedSeqs: promptSeqSet,
      partialMergeAllowedInDraft: true,
    })
    if (!decodedBatch.ok) {
      if (trigger !== 'manual') consolidation.recordParseFailure(targetSessionId, Date.now())
      return { committed: [], drafts: [], skippedReason: 'parse-failed' }
    }
    const parsed = { ok: decodedBatch.ok, candidates: [...decodedBatch.accepted] }
    consolidation.clearParseFailure(targetSessionId)

    const committed: MemoryConsolidateResult['committed'] = []
    const drafts: MemoryConsolidateResult['drafts'] = []
    const vetoedCueSeqs = new Set<number>(), vetoedDeniedSeqs = new Set<number>()
    const failedCandidateSeqs = new Set<number>(), handledSeqs = new Set<number>()
    let reinforcedCount = 0
    let leaseExpired = false
    let staleAborted = false
    const detailLabel = `${CONSOLIDATE_DETAIL_LABELS[trigger]}${isPetSession ? '（avenlo-pet）' : ''}`

    for (const candidate of parsed.candidates) {
      try {
        const validSeqs = candidate.seqs.filter(seq =>
          promptSeqSet.has(seq) && sourceTextBySeq.has(seq) && !store.isCueSeqSuppressed(targetSessionId, seq))
        if (validSeqs.length === 0) continue
        const adjacentEvents = new Set<typeof orderedUserEvents[number]>()
        const minValidSeq = Math.min(...validSeqs)
        for (const seq of validSeqs) {
          const nextEntry = orderedUserEvents.find(entry => entry.seq > seq)
          if (nextEntry !== undefined) adjacentEvents.add(nextEntry)
        }
        const isDenied = (text: string) => !passesPolicy(() => { refuseDeniedWrite(text) }, ctx, 'refuseDeniedWrite')
        const adjacentDeniedEvents = [...adjacentEvents].filter(entry => isDenied(entry.text))
        const targetedLaterDeniedEvents = orderedUserEvents.filter(entry =>
          entry.seq > minValidSeq && !adjacentEvents.has(entry) && isDenied(entry.text)
          && denialTargetsCandidate(entry.text, candidate.text))
        const allDeniedEvents = [...adjacentDeniedEvents, ...targetedLaterDeniedEvents]
        const laterDenials = allDeniedEvents.map(entry => entry.text)
        if (laterDenials.length > 0) {
          for (const seq of validSeqs) vetoedCueSeqs.add(seq)
          for (const entry of allDeniedEvents) vetoedDeniedSeqs.add(entry.seq)
        }
        const selectedTexts = validSeqs.map(seq => sourceTextBySeq.get(seq) ?? '').filter(Boolean)
        const multiTurnInputs = [...selectedTexts, ...laterDenials]
        if (!matchesMultiTurnWrite(multiTurnInputs, candidate.text) && !passesSemanticSafetyGate(multiTurnInputs, candidate.text)) {
          if (laterDenials.length === 0) for (const seq of validSeqs) failedCandidateSeqs.add(seq)
          continue
        }
        const combinedSource = selectedTexts.join('\n')
        if (!passesPolicy(() => { refuseSecrets(combinedSource); refuseSecrets(candidate.text) }, ctx, 'refuseSecrets')) {
          if (laterDenials.length === 0) for (const seq of validSeqs) failedCandidateSeqs.add(seq)
          continue
        }
        if (
          isKbEchoForSession(ctx, String(targetSessionId), candidate.text)
          || selectedTexts.some(src => isKbEchoForSession(ctx, String(targetSessionId), src))
        ) {
          for (const seq of validSeqs) vetoedCueSeqs.add(seq)
          continue
        }

        const inferredKind = defaultScopeKind(combinedSource)
        const isUnscopedPet = isPetSession && voiceOrigin === undefined
        const targetScope = resolveConsolidationScope(candidate.scope, combinedSource, view, isUnscopedPet)
        const wsOpt = pickDefined({ workspaceId: view.workspaceId ? String(view.workspaceId) : undefined })
        if (store.isTombstonedText(candidate.text, targetScope, { sessionId: String(targetSessionId), ...wsOpt })) continue
        const { explicitReplaces, explicitMerge, hasInvalidRef } = resolveConsolidationTargets(store, candidate, view)
        const isPromise = isExplicitPromiseText(candidate.text) || isExplicitPromiseText(combinedSource)
        const defaultPromiseExpiry = isPromise && (targetScope.kind === 'global' || targetScope.kind === 'workspace')
          ? new Date(Date.now() + PROMISE_DEFAULT_TTL_MS).toISOString() : undefined
        const hasToolSeq = validSeqs.some(seq => toolDerivedSeqs.has(seq))
        const userOnlyTexts = validSeqs.filter(seq => !toolDerivedSeqs.has(seq)).map(seq => sourceTextBySeq.get(seq) ?? '').filter(Boolean)
        const supportedByUserOnly = userOnlyTexts.length > 0 && (
          matchesMultiTurnWrite([...userOnlyTexts, ...laterDenials], candidate.text)
          || passesSemanticSafetyGate([...userOnlyTexts, ...laterDenials], candidate.text)
        )
        const toolDerivedCandidate = hasToolSeq && !supportedByUserOnly
        const rawTopic = candidate.topic
        const safeTopic = rawTopic !== undefined && passesPolicy(() => { refuseSecrets(rawTopic) }, ctx, 'refuseSecrets topic')
          ? rawTopic : undefined
        const inferredMeta = inferMemoryMetadata({
          text: candidate.text, category: candidate.category, scopeKind: targetScope.kind,
          detail: detailLabel, ...pickDefined({ topic: safeTopic }),
        })
        if (toolDerivedCandidate && (inferredMeta.kind === 'feedback' || targetScope.kind === 'global')) continue
        const toolOnlyRequiresDraft = toolDerivedCandidate && candidate.category !== 'shared_experience'
        const isVerifiedOwnerUtterance = !toolDerivedCandidate && userOnlyTexts.length > 0 && validSeqs.length > 0
        const sensitive = needsSensitiveConfirmation(candidate.text, detailLabel)
        const gate = planConsolidationCandidateGate({
          candidateText: candidate.text, category: candidate.category, scope: targetScope,
          trustTier: toolOnlyRequiresDraft ? 'T3_UNTRUSTED' : 'T2_CONSOLIDATED',
          domain: inferredMeta.domain, kind: inferredMeta.kind,
          hasExplicitTargets: explicitReplaces !== undefined || explicitMerge !== undefined || hasInvalidRef,
          sensitive, activeRecords: activeSnapshot,
          verifiedOwnerUtterance: isVerifiedOwnerUtterance, sourceKind: 'session',
          ...pickDefined({ topic: safeTopic ?? inferredMeta.topic, explicitReplacesId: explicitReplaces }),
        })
        if (gate.action === 'discard_noise') continue
        const explicitSlotKey = candidate.slotKey ?? (
          candidate.subject !== undefined && candidate.attribute !== undefined
            ? `${candidate.subject}::${candidate.attribute}` : undefined
        )
        const candidateSlotKeys = extractConsolidationSlotKeys([candidate.text, ...selectedTexts], {
          domain: inferredMeta.domain, kind: inferredMeta.kind, ...pickDefined({ slotKey: explicitSlotKey }),
        })
        if (gate.action === 'reinforce_existing' && gate.matchedRecordId !== undefined) {
          const matchedRecord = activeSnapshot.find(r => r.id === gate.matchedRecordId)
          if (
            matchedRecord !== undefined
            && matchedRecord.category === candidate.category
            && sameExactScope(matchedRecord.scope, targetScope)
          ) {
            const reinforceSlotKeys = matchedRecord.slotKey !== undefined
              ? [...new Set([...candidateSlotKeys, matchedRecord.slotKey])] : candidateSlotKeys
            const targetGate = buildTargetScopedWriteGate(batchGate, slotBaselineSnapshot, [gate.matchedRecordId], reinforceSlotKeys)
            const reinforceGate = verifyStoreWriteGateBeforeAsyncCommit(store, targetGate)
            if (!reinforceGate.ok) throw new WriteGateStaleError(reinforceGate.stale)
            const reinforced = await store.reinforceExisting(gate.matchedRecordId, signal, targetGate)
            if (reinforced !== undefined) {
              reinforcedCount += 1
              for (const seq of validSeqs) handledSeqs.add(seq)
              batchGate = advanceWriteGateSnapshotRev(batchGate, store.getCommitSeq())
              activeSnapshot = store.listApproved(view)
              slotBaselineSnapshot = activeSnapshot
            } else {
              for (const seq of validSeqs) failedCandidateSeqs.add(seq)
            }
            continue
          }
        }
        const candidateTrustTier = toolOnlyRequiresDraft ? 'T3_UNTRUSTED' : 'T2_CONSOLIDATED'
        const candidateCondition = candidate.condition?.trim()
        const builtBeliefState = candidateCondition !== undefined && candidateCondition.length > 0
          ? createInitialBeliefState({
            trustTier: candidateTrustTier,
            kind: inferredMeta.kind,
            conditions: [candidateCondition],
            nowIso: new Date().toISOString(),
          })
          : undefined
        const beliefState = builtBeliefState !== undefined && (builtBeliefState.conditions?.length ?? 0) > 0
          ? builtBeliefState
          : undefined
        const proposal: MemoryProposal = {
          category: candidate.category, text: candidate.text, scope: targetScope,
          source: { kind: 'session', sessionId: targetSessionId, seqs: validSeqs, detail: detailLabel, nature: 'reported' },
          domain: inferredMeta.domain, kind: inferredMeta.kind, mastery: inferredMeta.mastery, facets: inferredMeta.facets,
          trustTier: candidateTrustTier,
          tier: gate.assessment.tier, reusableKind: gate.assessment.reusableKind, valueScore: gate.assessment.score,
          ...pickDefined({
            topic: safeTopic ?? inferredMeta.topic, contextCondition: inferredMeta.contextCondition,
            expiresAt: defaultPromiseExpiry, replaces: explicitReplaces ?? gate.replacesId, merge: explicitMerge,
            occurredFrom: gate.occurredFrom, conflictGroupId: gate.conflictGroupId, evolutionIntent: candidate.evolutionIntent,
            beliefState,
          }),
        }
        const prepared = store.prepareWrite(proposal, view)
        const conflict = requiresConsolidationConflictDraft({
          gate, preparedReplaces: prepared.replaces, preparedMerge: prepared.merge,
          explicitReplaces, explicitMerge, hasInvalidRef,
        })
        const globalUpgrade = targetScope.kind === 'global'
          && (inferredKind !== 'global' || (isUnscopedPet && candidate.scope !== undefined && candidate.scope !== 'global'))
        const workspaceUpgrade = targetScope.kind === 'workspace' && inferredKind === 'session'
        const zeroOverlapParaphrase = hasSameLanguageZeroOverlap([combinedSource], candidate.text), cautiousMode = store.cautious()
        const targetIds = [...new Set<MemoryId>([
          ...(explicitReplaces ? [explicitReplaces] : []), ...(explicitMerge ?? []), ...(gate.replacesId ? [gate.replacesId] : []),
          ...(gate.conflictPeerIds ?? []), ...(gate.scopedCoexistPeerIds ?? []),
          ...(prepared.replaces ? [prepared.replaces] : []), ...(prepared.merge ?? []),
        ])]
        const finalSlotKeys = prepared.slotKey !== undefined
          ? [...new Set([...candidateSlotKeys, prepared.slotKey])] : candidateSlotKeys
        const targetGate: WriteGateSnapshot = buildTargetScopedWriteGate(batchGate, slotBaselineSnapshot, targetIds, finalSlotKeys)
        const assertGateAndLease = () => {
          assertLeaseValid()
          const check = verifyStoreWriteGateBeforeAsyncCommit(store, targetGate)
          if (!check.ok) throw new WriteGateStaleError(check.stale)
        }
        const stageCandidateDraft = async (reason: NonNullable<MemoryDraft['draftReason']>, outputReason = reason) => {
          const draftOpts = {
            deferSensitiveConfirmation: true, draftReason: reason, ...pickDefined({ conflictPeerIds: gate.conflictPeerIds }),
            beforeCommit: assertGateAndLease, writeGate: targetGate,
          }
          const draft = await store.propose(prepared, signal, view, combinedSource, false, undefined, draftOpts)
          batchGate = advanceWriteGateSnapshotRev(batchGate, store.getCommitSeq())
          activeSnapshot = store.listApproved(view)
          slotBaselineSnapshot = activeSnapshot
          for (const seq of validSeqs) handledSeqs.add(seq)
          drafts.push({ id: draft.id, text: draft.text, reason: outputReason })
        }
        if (sensitive || conflict || globalUpgrade || workspaceUpgrade || zeroOverlapParaphrase || cautiousMode || toolOnlyRequiresDraft) {
          const reason: NonNullable<MemoryDraft['draftReason']> = sensitive ? 'sensitive' : conflict ? 'conflict' : toolOnlyRequiresDraft ? 'tool-derived' : (globalUpgrade || workspaceUpgrade) ? 'scope-upgrade' : zeroOverlapParaphrase ? 'unverified-paraphrase' : 'cautious'
          await stageCandidateDraft(reason, reason === 'tool-derived' ? 'cautious' : reason)
        } else {
          try {
            const written = await store.remember(proposal, view, signal, {
              approval: isVerifiedOwnerUtterance ? `consolidate:${trigger}` : `consolidate-indirect:${trigger}`,
              verifiedSourceText: combinedSource, baseCommitSeq, writeGate: targetGate,
              ...pickDefined({ allowCoexistIds: gate.scopedCoexistPeerIds }), beforeCommit: assertLeaseValid,
            })
            batchGate = advanceWriteGateSnapshotRev(batchGate, store.getCommitSeq())
            activeSnapshot = store.listApproved(view)
            slotBaselineSnapshot = activeSnapshot
            for (const seq of validSeqs) handledSeqs.add(seq)
            if (written.state === 'active' && written.record !== undefined) committed.push({ id: written.record.id, text: written.record.text, sourceRefs: validSeqs.map(seq => `${targetSessionId}#${String(seq)}`) })
            else if (written.state === 'draft' && written.draft !== undefined) drafts.push({ id: written.draft.id, text: written.draft.text, reason: written.draft.draftReason ?? 'cautious' })
          } catch (rememberError) {
            signal.throwIfAborted()
            if (rememberError instanceof WriteGateStaleError) throw rememberError
            if (/冲突|conflicts|replaces|merge/iu.test(errorMessage(rememberError))) await stageCandidateDraft('conflict')
            else throw rememberError
          }
        }
      } catch (candidateError) {
        signal.throwIfAborted()
        if (candidateError instanceof WriteGateStaleError) { staleAborted = true; break }
        if (errorMessage(candidateError).includes('consolidation lease expired')) { leaseExpired = true; break }
        for (const seq of candidate.seqs) failedCandidateSeqs.add(seq)
      }
    }

    if (staleAborted || leaseExpired) {
      if (handledSeqs.size > 0) {
        const partialCueIds = unconsolidated
          .filter(cue => handledSeqs.has(cue.seq) && !failedCandidateSeqs.has(cue.seq))
          .map(cue => cue.id)
        if (partialCueIds.length > 0) {
          await store.markCuesConsolidated(partialCueIds, { sessionId: targetSessionId }, signal)
        }
      }
      return { committed, drafts, skippedReason: staleAborted ? 'stale-write-gate' : 'in-flight' }
    }
    const noOutcomes = committed.length === 0 && drafts.length === 0 && reinforcedCount === 0
    if ((parsed.candidates.length > 0 || decodedBatch.rejected.length > 0) && noOutcomes) {
      if (isPetSession) {
        const rejectedIds = [...new Set([
          ...blockedSecretCueIds,
          ...unconsolidated.filter(cue => vetoedCueSeqs.has(cue.seq)).map(cue => cue.id),
          ...blockedDeniedCues.filter(cue => vetoedDeniedSeqs.has(cue.seq)).map(cue => cue.id),
        ])]
        if (rejectedIds.length > 0) await store.markCuesConsolidated(rejectedIds, { sessionId: targetSessionId }, signal)
      }
      return { committed: [], drafts: [], skippedReason: 'candidates-rejected' }
    }
    for (const rejection of decodedBatch.rejected) {
      for (const seq of rejection.seqs ?? []) {
        if (promptSeqSet.has(seq) && !handledSeqs.has(seq) && !vetoedCueSeqs.has(seq)) failedCandidateSeqs.add(seq)
      }
    }

    const failedCueIds = new Set(unconsolidated.filter(cue => failedCandidateSeqs.has(cue.seq)).map(cue => cue.id))
    const finalConsolidatedCueIds = consolidatedCueIds.filter(id => !failedCueIds.has(id))
    if (finalConsolidatedCueIds.length > 0 || dreamDay !== undefined) {
      await store.markCuesConsolidated(finalConsolidatedCueIds, { sessionId: targetSessionId, ...pickDefined({ dreamDay }) }, signal)
    }
    let hygieneSummary: MemoryConsolidateResult['hygieneSummary']
    if (trigger === 'dream' && !signal.aborted && !runtimeDb.isClosed() && runtimeDb.isConsolidationLeaseValid(lease)) {
      const res = await runDreamHygieneSafely(store, view, lease, signal, assertLeaseValid, 2)
      if (res.expired) return { committed, drafts, skippedReason: 'in-flight' }
      for (const staged of res.hygiene.stagedDrafts) drafts.push({ id: staged.id, text: staged.text, reason: 'dream-hygiene' })
      hygieneSummary = toHygieneSummary(res.hygiene)
    }
    if (committed.length > 0 && !signal.aborted && !runtimeDb.isClosed()) {
      if (options.recallStrategy === 'model-first') {
        const bg = enrichMemoryCardsWithModel({ ctx, agent, store, view, signal, maxBatch: 8 }).catch((error: unknown) => {
          if (!signal.aborted) ctx.logger.debug('memory: post-consolidate model enrichment deferred: %s', error)
        })
        void options.trackBackgroundTask?.(bg)
      }
      if (store.getResolvedEmbedding().mode !== 'lexical') {
        void options.trackBackgroundTask?.(store.warmVectorsAsync(signal, 32).catch((error: unknown) => {
          if (!signal.aborted) ctx.logger.debug('memory: post-consolidate vector warmup deferred: %s', error)
        }))
      }
    }
    return { committed, drafts, ...pickDefined({ hygieneSummary }) }
  } finally {
    consolidation.leaveFlight(targetSessionId)
    if (!runtimeDb.isClosed()) runtimeDb.releaseConsolidationLease(lease)
  }
}

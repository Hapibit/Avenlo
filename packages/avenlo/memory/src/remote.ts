/** 官方 Remote 适配器；复用原 Host 实例，不另外打开存储或调用模型。 */
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import {
  decodeStrictBatchDecisions,
  type BatchSourceEvidence,
  type EvolutionIntentKind,
  type StrictDecisionCandidate,
} from './decision-decoder.ts'
import { errorMessage, isPlainRecord, pickDefined } from './internal-helpers.ts'
import {
  advanceWriteGateSnapshotRev, buildTargetScopedWriteGate, captureStoreWriteGateSnapshot,
  refreshBatchSnapshotAfterAsyncStep, verifyStoreWriteGateBeforeAsyncCommit, WriteGateStaleError, type WriteGateSnapshot,
} from './write-gate.ts'
import {
  BACKGROUND_REVIEW_TIMEOUT_MS, backgroundText, MAX_BACKGROUND_REVIEW_CHARS, tryBackgroundText,
} from './remote-background-text.ts'
import { verifyLocalCardEditDiffs } from './store-policy.ts'
import type { ConsolidationLeaseReceipt } from './runtime-db.ts'
import { readVerifiedUserEventText } from './tools.ts'
import type { MemoryStore } from './store.ts'
import type { MemoryHost } from './approval.ts'
import { planConsolidationCandidateGate, requiresConsolidationConflictDraft } from './memory-governance-ops.ts'
import type { CreateProspectiveTriggerInput, ProspectiveTrigger } from './prospective-memory.ts'
import type {
  ConflictArbitrationAction, MemoryCardEditDiff, MemoryCardScanReport, MemoryCategory, MemoryConsolidateResult, MemoryConsolidateTrigger,
  MemoryDecision, MemoryDomain, MemoryDraft, MemoryDreamHygieneResult, MemoryHealthReport, MemoryId, MemoryKind,
  MemoryLedgerReport, MemoryMastery, MemoryOverview, MemoryOwnerCommand, MemoryOwnerFilter, MemoryOwnerPlan,
  MemoryOwnerQuery, MemoryOwnerResult, MemoryPetDigestItem, MemoryPreference, MemoryPreferenceUpdate, MemoryProposal,
  MemoryRecallStrategy, MemoryRecord, MemoryRevertResult, MemoryScope, MemoryView, MemoryWriteResult,
  ResolveConflictResult, SessionMemoryLens, SessionMemoryPolicy,
} from './types.ts'
import { enrichMemoryCardsWithModel } from './llm-index.ts'
import { memoryView } from './workspace.ts'
import { isLiveNonSubagentRoot } from './subagent-bridge.ts'
import { inferMemoryMetadata, PROMISE_DEFAULT_TTL_MS } from './confirmation-policy.ts'
import {
  needsSensitiveConfirmation, defaultScope, defaultScopeKind, isExplicitPromiseText, isTemporaryMemory, refuseSecrets,
} from './evolution.ts'
import { classifyToolCollaborationCue, isPetEphemeralSession, voiceOriginSessionId } from './cues.ts'
import {
  denialTargetsCandidate, hasSameLanguageZeroOverlap, matchesMultiTurnWrite, passesSemanticSafetyGate, refuseDeniedWrite,
} from './authority.ts'
import { memoryId } from './durable.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { avenloMemoryUi: MemoryUiRemote }
}

export { BACKGROUND_REVIEW_TIMEOUT_MS, MAX_BACKGROUND_REVIEW_CHARS }

function isCompanionSilentService(value: unknown): value is { silent(): boolean } {
  return isPlainRecord(value) && typeof value['silent'] === 'function'
}

/** 巩固 prompt 最大字符上限，确保低于 tryGenerateEphemeral 的 8000 字符门限。 */
const MAX_CONSOLIDATE_PROMPT_CHARS = 7_600

const MEMORY_REVIEW_INSTRUCTION = '请检查下面这些当前会话可见的长期记忆，找出重复、可以合并或已经过时的条目。' +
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

function isSignalAborted(signal: AbortSignal): boolean { return signal.aborted }
function resolvedCall<T>(read: () => T | Promise<T>): Promise<T> { return new Promise((resolve) => { resolve(read()) }) }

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

type ObserveSessionEvents = (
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
      events = [...observed.events]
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
  const liveRoots = agents?.roots().filter(candidate => isLiveNonSubagentRoot(agents, candidate)) ?? []
  const agent = isPetSession
    ? (liveRoots.find(c => c.status === 'idle' && c.inbox.nextTurn.length + c.inbox.nextStep.length === 0) ?? liveRoots[0])
    : liveRoots.find(candidate => candidate.session.id === trimmedSessionId)
  if (agent === undefined) return { committed: [], drafts: [], skippedReason: 'missing-root-session' }

  const targetSessionId = isPetSession ? SessionId(trimmedSessionId) : agent.session.id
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

  const voiceOrigin = voiceOriginSessionId(trimmedSessionId)
  const resolveConsolidationView = (): MemoryView => (voiceOrigin !== undefined
    ? memoryView(ctx, voiceOrigin) : isPetSession ? { sessionId: targetSessionId } : memoryView(ctx, targetSessionId))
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
    const buildPrompt = (existingSubset: readonly string[], cueSubset: readonly { seq: number; text: string }[]) => [
      isPetSession ? PET_CONSOLIDATE_INSTRUCTION : CONSOLIDATE_INSTRUCTION,
      '', '当前可见已有长期记忆（供去重、replaces 与 merge 参考）：', existingSubset.join('\n') || '（空）',
      '', isPetSession ? '本会话（avenlo-pet 桌宠自由聊）待巩固已核验用户线索片段：' : '本会话待巩固真实用户原话片段：',
      cueSubset.map(entry => `[seq=${String(entry.seq)}] ${entry.text.replace(/\s+/gu, ' ').slice(0, 220)}`).join('\n'),
    ].join('\n')

    const minExistingFloor = Math.min(12, keptExistingLines.length), hardExistingFloor = Math.min(6, keptExistingLines.length)
    let prompt = buildPrompt(keptExistingLines, promptEntries)
    const trimPrompt = (cond: () => boolean, shrink: () => unknown) => {
      while (prompt.length > MAX_CONSOLIDATE_PROMPT_CHARS && cond()) { shrink(); prompt = buildPrompt(keptExistingLines, promptEntries) }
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
    const rawResponse = await tryBackgroundText(ctx, agent, prompt, signal, { store, storeDirectory })
    if (rawResponse === undefined) return { committed: [], drafts: [], skippedReason: 'llm-failed' }
    if (runtimeDb.isClosed() || !runtimeDb.isConsolidationLeaseValid(lease)) return { committed: [], drafts: [], skippedReason: 'in-flight' }
    const preCommitGate = verifyStoreWriteGateBeforeAsyncCommit(store, batchGate)
    if (!preCommitGate.ok) return { committed: [], drafts: [], skippedReason: 'stale-write-gate' }
    ;({ activeSnapshot, batchGate } = refreshBatchSnapshotAfterAsyncStep({ store, view, batchGate, preStepSnapshot: activeSnapshot }))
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
        const sensitive = needsSensitiveConfirmation(candidate.text, detailLabel)
        const gate = planConsolidationCandidateGate({
          candidateText: candidate.text, category: candidate.category, scope: targetScope,
          trustTier: toolOnlyRequiresDraft ? 'T3_UNTRUSTED' : 'T2_CONSOLIDATED',
          domain: inferredMeta.domain, kind: inferredMeta.kind,
          hasExplicitTargets: explicitReplaces !== undefined || explicitMerge !== undefined || hasInvalidRef,
          sensitive, activeRecords: activeSnapshot, ...pickDefined({ topic: safeTopic ?? inferredMeta.topic }),
        })
        if (gate.action === 'discard_noise') continue
        if (gate.action === 'reinforce_existing' && gate.matchedRecordId !== undefined) {
          const targetGate = buildTargetScopedWriteGate(batchGate, activeSnapshot, [gate.matchedRecordId])
          const reinforceGate = verifyStoreWriteGateBeforeAsyncCommit(store, targetGate)
          if (!reinforceGate.ok) throw new WriteGateStaleError(reinforceGate.stale)
          const reinforced = await store.reinforceExisting(gate.matchedRecordId, signal, targetGate)
          if (reinforced !== undefined) {
            reinforcedCount += 1
            for (const seq of validSeqs) handledSeqs.add(seq)
            batchGate = advanceWriteGateSnapshotRev(batchGate, store.getCommitSeq())
            activeSnapshot = store.listApproved(view)
          } else {
            for (const seq of validSeqs) failedCandidateSeqs.add(seq)
          }
          continue
        }
        const proposal: MemoryProposal = {
          category: candidate.category, text: candidate.text, scope: targetScope,
          source: { sessionId: targetSessionId, seqs: validSeqs, detail: detailLabel, nature: 'reported' },
          domain: inferredMeta.domain, kind: inferredMeta.kind, mastery: inferredMeta.mastery, facets: inferredMeta.facets,
          trustTier: toolOnlyRequiresDraft ? 'T3_UNTRUSTED' : 'T2_CONSOLIDATED',
          tier: gate.assessment.tier, reusableKind: gate.assessment.reusableKind, valueScore: gate.assessment.score,
          ...pickDefined({
            topic: safeTopic ?? inferredMeta.topic, contextCondition: inferredMeta.contextCondition,
            expiresAt: defaultPromiseExpiry, replaces: explicitReplaces ?? gate.replacesId, merge: explicitMerge,
            occurredFrom: gate.occurredFrom, conflictGroupId: gate.conflictGroupId, evolutionIntent: candidate.evolutionIntent,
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
        const targetGate: WriteGateSnapshot = buildTargetScopedWriteGate(batchGate, activeSnapshot, targetIds)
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
          batchGate = advanceWriteGateSnapshotRev(batchGate, store.getCommitSeq()); activeSnapshot = store.listApproved(view)
          for (const seq of validSeqs) handledSeqs.add(seq)
          drafts.push({ id: draft.id, text: draft.text, reason: outputReason })
        }
        if (sensitive || conflict || globalUpgrade || workspaceUpgrade || zeroOverlapParaphrase || cautiousMode || toolOnlyRequiresDraft) {
          const reason: NonNullable<MemoryDraft['draftReason']> = sensitive ? 'sensitive' : conflict ? 'conflict' : toolOnlyRequiresDraft ? 'tool-derived' : (globalUpgrade || workspaceUpgrade) ? 'scope-upgrade' : zeroOverlapParaphrase ? 'unverified-paraphrase' : 'cautious'
          await stageCandidateDraft(reason, reason === 'tool-derived' ? 'cautious' : reason)
        } else {
          try {
            const written = await store.remember(proposal, view, signal, {
              approval: `consolidate:${trigger}`, verifiedSourceText: combinedSource, baseCommitSeq, writeGate: targetGate,
              ...pickDefined({ allowCoexistIds: gate.scopedCoexistPeerIds }), beforeCommit: assertLeaseValid,
            })
            batchGate = advanceWriteGateSnapshotRev(batchGate, store.getCommitSeq())
            activeSnapshot = store.listApproved(view)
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

/** 用户记忆簿；所有查看/更正/忘记均复用原 Host 真源。 */
export class MemoryUiRemote extends TypertRemoteService {
  /** 订阅本地 Owner 已提交记忆修订序号（不暴露记录内容）。 */
  @Remote({ mode: 'stream' })
  watchChanges(signal: AbortSignal): AsyncIterable<number> {
    return this.store.watchChanges(this.ownerControl(signal))
  }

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
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new Error('memory: 仅Host拥有者可以管理全局记忆。')
    }
    const combined = AbortSignal.any([this.lifetime, signal])
    combined.throwIfAborted()
    return combined
  }

  private runOwnerCall<T>(signal: AbortSignal, fn: () => T | Promise<T>): Promise<T> {
    return resolvedCall(() => {
      this.ownerControl(signal)
      return fn()
    })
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

  private syncStaleSafely(readOnly = false): Promise<boolean> {
    return this.store.syncIfStaleOnDisk(readOnly ? { readOnly: true } : undefined).catch((error: unknown) => {
      this.ctx.logger.debug('memory: syncIfStaleOnDisk degraded: %s', error)
      return false
    })
  }

  private control(agent: Agent, signal: AbortSignal): { combined: AbortSignal; view: MemoryView } {
    const principalKind: string | undefined = this.ctx.invocation?.peer.principal.kind
    if (principalKind !== undefined && principalKind !== 'owner') throw new Error('memory: 仅Host拥有者可以管理全局记忆。')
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
    return {
      text, category, scope,
      source: { sessionId: agent.session.id, seqs: [], detail: '用户在记忆簿直接编辑', nature: 'reported' },
      ...pickDefined({ expiresAt: expiresAt && expiresAt !== '' ? expiresAt : undefined }),
    }
  }

  private async loadOverview(fn: () => MemoryOverview | Promise<MemoryOverview>): Promise<MemoryOverview> {
    await this.syncStaleSafely()
    return fn()
  }

  private async runHealth(signal: AbortSignal, view?: MemoryView): Promise<MemoryHealthReport> {
    await this.syncStaleSafely(true)
    signal.throwIfAborted()
    return this.store.inspectHealth(view)
  }

  private async runDream(signal: AbortSignal, view?: MemoryView): Promise<MemoryDreamHygieneResult> {
    await this.syncStaleSafely()
    signal.throwIfAborted()
    return this.store.runDreamHygiene(pickDefined({ view, signal }))
  }

  /** 全局人类管理只读分页视图。 */
  @Remote
  ownerOverview(
    filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    return resolvedCall(() => {
      this.ownerControl(signal)
      return this.loadOverview(() => this.store.ownerOverview(filter, pendingPage, approvedPage, historyPage, evolutionPage))
    })
  }

  /** 全局人类管理只读搜索视图。 */
  @Remote
  ownerSearch(
    filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number, historyPage: number,
    evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    return resolvedCall(() => {
      this.ownerControl(signal)
      return this.loadOverview(() => this.store.ownerOverview(filter, pendingPage, approvedPage, historyPage, evolutionPage, query))
    })
  }

  /** 只读核对长期账本 `memories.json` 完整性。 */
  @Remote
  async verifyLedger(signal: AbortSignal): Promise<MemoryLedgerReport> { return this.store.verifyLedger(this.ownerControl(signal)) }

  /** 全局用户更新已有事实的置顶/重要度。 */
  @Remote
  setOwnerPreference(
    id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal,
  ): Promise<MemoryPreference> {
    return resolvedCall(() => this.store.setOwnerPreference(id, update, expected, this.ownerControl(signal)))
  }

  /** 会话用户更新当前可见事实的置顶/重要度。 */
  @Remote
  setSessionPreference(
    agent: Agent, id: MemoryId, update: MemoryPreferenceUpdate, expected: MemoryPreference | null, signal: AbortSignal,
  ): Promise<MemoryPreference> {
    return resolvedCall(() => {
      const { combined, view } = this.control(agent, this.ownerControl(signal))
      return this.store.setOwnerPreference(id, update, expected, combined, view)
    })
  }

  /** 保存 Host 一次性精确变更预览（不写入真源）。 */
  @Remote
  prepareOwner(command: MemoryOwnerCommand, signal: AbortSignal): Promise<MemoryOwnerPlan> {
    return resolvedCall(() => {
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

  /** 消费并原子提交 Host 登记的一次性预览计划。 */
  @Remote
  async commitOwner(planId: string, signal: AbortSignal): Promise<MemoryOwnerResult> {
    return this.store.commitOwner(planId, this.ownerControl(signal))
  }

  /** 丢弃预览计划，不写入真源。 */
  @Remote
  cancelOwner(planId: string, signal: AbortSignal): Promise<void> {
    return resolvedCall(() => {
      this.ownerControl(signal)
      this.store.cancelOwner(planId)
    })
  }

  /** 当前会话记忆簿只读分页查看。 */
  @Remote
  overview(
    agent: Agent, pendingPage: number, approvedPage: number, historyPage: number, evolutionPage: number, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    return resolvedCall(() => {
      const { combined, view } = this.control(agent, signal)
      return this.loadOverview(() => this.store.sessionOverview(view, 'all', pendingPage, approvedPage, historyPage, evolutionPage, undefined, combined))
    })
  }

  /** 当前会话记忆簿按范围/分类/关键词搜索并分页查看。 */
  @Remote
  sessionSearch(
    agent: Agent, filter: MemoryOwnerFilter, pendingPage: number, approvedPage: number,
    historyPage: number, evolutionPage: number, query: MemoryOwnerQuery, signal: AbortSignal,
  ): Promise<MemoryOverview> {
    return resolvedCall(() => {
      const { combined, view } = this.control(agent, signal)
      return this.loadOverview(() =>
        this.store.sessionOverview(view, filter, pendingPage, approvedPage, historyPage, evolutionPage, query, combined))
    })
  }

  /** 打开官方草稿审阅问答卡，不触发模型请求。 */
  @Remote
  review(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<MemoryDecision> {
    return resolvedCall(() => {
      const { combined, view } = this.control(agent, signal)
      return ids.length === 0 ? { approve: [], reject: [] } : this.host.confirm(ids, { agent, signal: combined, view })
    })
  }

  /** 在后台请求一次非持久化记忆整理建议文本。 */
  @Remote
  async requestReview(agent: Agent, signal: AbortSignal): Promise<{ text: string }> {
    const { combined, view } = this.control(agent, signal)
    const listing = this.store.listApproved(view).slice(0, 80)
      .map((record, index) => `${index + 1}. [${record.category}] ${record.text}`).join('\n').slice(0, 6000)
    return { text: await backgroundText(this.ctx, agent, `${MEMORY_REVIEW_INSTRUCTION}\n\n当前可见的长期记忆：\n${listing || '（空）'}`, combined) }
  }

  /** 用户手动保存长期记忆（敏感内容或跨范围提升全局先弹窗确认）。 */
  @Remote
  remember(
    agent: Agent, text: string, category: MemoryCategory,
    scope: MemoryScope['kind'] | undefined, expiresAt: string | undefined, signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    const { combined, view } = this.control(agent, signal)
    const cleanExpiresAt = expiresAt === '' ? undefined : expiresAt
    const inferredKind = defaultScopeKind(text, cleanExpiresAt)
    const selected = scope === undefined ? defaultScope(text, view, cleanExpiresAt) : this.scope(scope, view)
    return this.host.write(
      this.input(agent, text, category, selected, expiresAt),
      view,
      { agent, signal: combined, view },
      needsSensitiveConfirmation(text) || (scope === 'global' && inferredKind !== 'global'),
    )
  }

  private executeCorrection(
    agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal, evolutionIntent?: EvolutionIntentKind,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    const { combined, view } = this.control(agent, signal)
    const old = this.store.get(id, view)
    if (old === undefined) throw new Error('memory: 当前条目已失效或不可见。')
    const input: MemoryProposal = {
      ...this.input(agent, text, old.category, old.scope, expiresAt),
      replaces: old.id,
      ...pickDefined({ evolutionIntent }),
    }
    return needsSensitiveConfirmation(text)
      ? this.host.write(input, view, { agent, signal: combined, view }, true)
      : this.store.correct(input, view, combined, { confirmed: true, approval: 'user-edit' })
  }

  /** 用户更正可见条目并保留演化历史（默认沿用状态变迁 `change` 兼容旧调用方）。 */
  @Remote
  correct(
    agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    return this.executeCorrection(agent, id, text, expiresAt, signal)
  }

  /** 用户显式指定演化意图（`change` 状态变迁 vs `correct` 纠错失效并清理错误情景线）更正可见条目。 */
  @Remote
  correctWithIntent(
    agent: Agent, id: MemoryId, text: string, expiresAt: string | undefined, evolutionIntent: 'change' | 'correct', signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    const allowedIntents: readonly string[] = ['change', 'correct']
    if (!allowedIntents.includes(evolutionIntent)) {
      throw new Error('memory: evolutionIntent 必须为 "change" 或 "correct"。')
    }
    return this.executeCorrection(agent, id, text, expiresAt, signal, evolutionIntent)
  }

  /** 变更记忆作用域（扩为 global 或跨会话收敛至 session 先确认）。 */
  @Remote
  changeScope(
    agent: Agent, id: MemoryId, kind: MemoryScope['kind'], signal: AbortSignal,
  ): Promise<MemoryWriteResult | { cancelled: true }> {
    const { combined, view } = this.control(agent, signal)
    const old = this.store.get(id, view)
    if (old === undefined) throw new Error('memory: 当前条目已失效或不可见。')
    const input = { ...this.input(agent, old.text, old.category, this.scope(kind, view), old.expiresAt), replaces: id }
    const crossSessionDowngrade = kind === 'session' && old.scope.kind === 'global'
      && (old.source.kind === 'owner-ui' || old.source.kind === 'subagent-proposal' || old.source.sessionId !== view.sessionId)
    if ((kind === 'global' && old.scope.kind !== 'global') || crossSessionDowngrade) {
      return this.host.write(input, view, { agent, signal: combined, view }, true)
    }
    return this.store.correct(input, view, combined, { confirmed: true, approval: 'user-scope' })
  }

  /** 忘记当前会话可见的 1–20 条记忆及派生依赖。 */
  @Remote
  async forget(agent: Agent, ids: MemoryId[], signal: AbortSignal): Promise<{ forgotten: MemoryId[] }> {
    const { combined, view } = this.control(agent, signal)
    if (ids.length < 1 || ids.length > 20 || new Set(ids).size !== ids.length) throw new Error('memory: 需要1–20个不同条目。')
    const records = ids.map((id) => {
      const row = this.store.getForgettable(id, view)
      if (!row) throw new Error('memory: 条目已失效或不可见。')
      return row
    })
    await this.store.forget(ids, combined, records, view)
    return { forgotten: ids }
  }

  /** 撤销指定演化生成恢复版本。 */
  @Remote
  undo(agent: Agent, id: string, signal: AbortSignal): Promise<MemoryRecord[]> {
    const { combined, view } = this.control(agent, signal)
    return this.store.undo(id, view, combined)
  }

  /** 一键撤销单次工具或会话记忆写入。 */
  @Remote
  async revertWrite(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<MemoryRevertResult> {
    const { combined, view } = this.control(agent, signal)
    return this.store.revertWrite(id, view, combined)
  }

  /** 切换谨慎模式开关。 */
  @Remote
  async setCautious(agent: Agent, enabled: boolean, signal: AbortSignal): Promise<{ enabled: boolean }> {
    const { combined } = this.control(agent, signal)
    await this.store.setCautious(enabled, combined)
    return { enabled: this.store.cautious() }
  }

  /** 当前会话删除单条可见近期要点。 */
  @Remote
  async removeRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ removed: boolean }> {
    const { combined, view } = this.control(agent, signal)
    return { removed: await this.store.removeRecentNote(id, combined, view) }
  }

  /** 当前会话撤回单条近期要点的跨会话共享。 */
  @Remote
  async unshareRecent(agent: Agent, id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }> {
    const { combined, view } = this.control(agent, signal)
    return { id: (await this.store.unshareRecentNote(id, combined, view)).id, sharing: 'session' }
  }

  /** 全局管理页删除单条近期要点。 */
  @Remote
  async removeOwnerRecent(id: string, signal: AbortSignal): Promise<{ removed: boolean }> {
    return { removed: await this.store.removeRecentNote(id, this.ownerControl(signal)) }
  }

  /** 全局管理页撤回单条近期要点的跨会话共享。 */
  @Remote
  async unshareOwnerRecent(id: string, signal: AbortSignal): Promise<{ id: string; sharing: 'session' }> {
    return { id: (await this.store.unshareRecentNote(id, this.ownerControl(signal))).id, sharing: 'session' }
  }

  /** 读取未巩固海马体线索计数、轻提示标记与最近做梦日期。 */
  @Remote
  getCueStatus(sessionId?: string, signal?: AbortSignal): Promise<{ count: number; shouldPrompt: boolean; lastDreamDay?: string }> {
    return resolvedCall(() => { this.resolveOwnerSignal(signal); return this.store.getCueStatus(sessionId) })
  }

  /** 在指定主会话（及待巩固桌宠会话）触发海马体记忆巩固提取。 */
  @Remote
  async consolidateNow(sessionId: string, trigger?: 'manual' | 'compaction', signal?: AbortSignal): Promise<{
    committed: { id: string; text: string; sourceRefs: string[] }[]
    drafts: { id: string; text: string; reason: string }[]
    skippedReason?: string
  }> {
    const combined = this.resolveOwnerSignal(signal)
    const effectiveTrigger = trigger === 'compaction' ? 'compaction' : 'manual'
    const runTrackedConsolidation = (targetId: string, observeFn?: ObserveSessionEvents) => {
      const task = consolidateCues({
        ctx: this.ctx, store: this.store, sessionId: targetId, trigger: effectiveTrigger, signal: combined,
        ...pickDefined({ observe: observeFn, recallStrategy: this.getRecallStrategy?.(), trackBackgroundTask: this.trackBackgroundTask }),
      })
      return this.trackBackgroundTask === undefined ? task : this.trackBackgroundTask(task)
    }
    const primary = await runTrackedConsolidation(sessionId, this.observe)
    const callerSession = sessionId.trim()
    if (isPetEphemeralSession(callerSession) || isSignalAborted(combined)) return primary
    const petSessionIds = this.store.listPendingPetSessionIds().filter((id) => {
      const origin = voiceOriginSessionId(id); return origin === undefined || origin === callerSession
    })
    if (petSessionIds.length === 0) return primary
    const committed = [...primary.committed], drafts = [...primary.drafts]
    let petConsolidatedAny = false
    for (const petSessionId of petSessionIds) {
      if (isSignalAborted(combined)) break
      const petResult = await runTrackedConsolidation(petSessionId)
      if (petResult.committed.length > 0 || petResult.drafts.length > 0) {
        petConsolidatedAny = true; committed.push(...petResult.committed); drafts.push(...petResult.drafts)
      }
    }
    return petConsolidatedAny ? { committed, drafts } : primary
  }

  /** 忽略未巩固线索整理轻提示直到产生新线索。 */
  @Remote async dismissCuePrompt(sessionId?: string, signal?: AbortSignal): Promise<void> {
    await this.store.dismissCuePrompt(sessionId, this.resolveOwnerSignal(signal))
  }

  /** 读取供桌宠与界面消费的近 7 日全局脱敏非敏感摘要。 */
  @Remote
  getPetDigest(_sessionId?: string, signal?: AbortSignal): Promise<readonly MemoryPetDigestItem[]> {
    return resolvedCall(() => { this.resolveOwnerSignal(signal); return this.store.getPetDigest() })
  }

  private parseSubagentPreviewText(payloadJson: string): string {
    try {
      const parsed: unknown = JSON.parse(payloadJson)
      if (isPlainRecord(parsed) && typeof parsed['text'] === 'string') {
        return parsed['text'].replaceAll(/[\x00-\x1f\x7f]/gu, ' ').replaceAll(/\s+/gu, ' ').trim().slice(0, 120)
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        this.ctx.logger.debug('memory: unexpected subagent proposal payloadJson parse failure: %s', error)
      }
    }
    return ''
  }

  /** 会话侧一等原子挪窝/重新归类/升格全局。 */
  @Remote moveOrPromote(
    agent: Agent, id: MemoryId,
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
    const { combined, view } = this.control(agent, signal), { scopeKind, ...rest } = update
    const nextScope = scopeKind === undefined ? undefined : this.scope(scopeKind, view)
    const overlap = this.ctx.get('workspaceRegistry') === undefined ? undefined : (f: MemoryScope, s: MemoryScope) => this.ownerOverlap(f, s)
    return this.store.moveOrPromote(id, { ...pickDefined(rest), ...pickDefined({ scope: nextScope }) }, view, combined, overlap)
  }

  /** Owner 全局视图原子挪窝/重新归类/升格全局。 */
  @Remote moveOrPromoteOwner(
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
    return this.store.moveOrPromote(id, update, undefined, this.ownerControl(signal), (first, second) => this.ownerOverlap(first, second))
  }

  /** 会话侧推进学习域 FSRS-6 复测打分。 */
  @Remote recordStudyReview(
    agent: Agent, id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal,
  ): Promise<{ readonly record: MemoryRecord; readonly promotedToMastered: boolean }> {
    const { combined, view } = this.control(agent, signal); return this.store.recordStudyReview(id, rating, view, combined)
  }

  /** Owner 全局视图推进学习域 FSRS-6 复测打分。 */
  @Remote recordOwnerStudyReview(id: MemoryId, rating: 1 | 2 | 3 | 4, signal: AbortSignal): Promise<
    { readonly record: MemoryRecord; readonly promotedToMastered: boolean }
  > { return this.store.recordStudyReview(id, rating, undefined, this.ownerControl(signal)) }

  /** 列出当前视图到期的 FSRS-6 学习复测队列。 */
  @Remote listDueStudyReviews(agent: Agent, limit: number | undefined, signal: AbortSignal): Promise<
    { readonly record: MemoryRecord; readonly urgency: number }[]
  > { return resolvedCall(() => this.store.listDueStudyReviews(this.control(agent, signal).view, limit ?? 10)) }

  /** Owner 全局视角列出到期的学习复习条目。 */
  @Remote listOwnerDueStudyReviews(limit: number | undefined, signal: AbortSignal): Promise<
    { readonly record: MemoryRecord; readonly urgency: number }[]
  > { return resolvedCall(() => { this.ownerControl(signal); return this.store.listDueStudyReviews(undefined, limit ?? 10) }) }

  /** 按事务/版本 ID 执行前向版本级因果闭包回滚。 */
  @Remote rollbackCausalClosure(agent: Agent, targetTxIdOrRecordId: string, signal: AbortSignal): Promise<
    { readonly restored: MemoryRecord[]; readonly contaminatedIds: readonly MemoryId[]; readonly needsReverifyIds: readonly MemoryId[] }
  > {
    const { combined, view } = this.control(agent, signal)
    return this.store.rollbackCausalClosure(targetTxIdOrRecordId, view, combined)
  }

  /** Owner 全局视图执行因果闭包回滚。 */
  @Remote rollbackOwnerCausalClosure(targetTxIdOrRecordId: string, signal: AbortSignal): Promise<
    { readonly restored: MemoryRecord[]; readonly contaminatedIds: readonly MemoryId[]; readonly needsReverifyIds: readonly MemoryId[] }
  > { return this.store.rollbackCausalClosure(targetTxIdOrRecordId, undefined, this.ownerControl(signal)) }

  /** 扫描本地 `files/cards/*.md` 的外部编辑器修改。 */
  @Remote scanLocalCardEdits(signal: AbortSignal): Promise<MemoryCardScanReport> {
    this.ownerControl(signal); return this.store.scanLocalCardEdits()
  }

  /** 提交用户确认后的本地 Markdown 卡片修改。 */
  @Remote async commitLocalCardEdits(
    diffs: MemoryCardEditDiff[], signal: AbortSignal,
  ): Promise<{ readonly updated: number; readonly deleted: number; readonly skipped: number }> {
    const combined = this.ownerControl(signal), scanned = await this.store.scanLocalCardEdits()
    const verified = verifyLocalCardEditDiffs(diffs, scanned.diffs)
    const result = await this.store.commitLocalCardEdits(verified, combined, (first, second) => this.ownerOverlap(first, second))
    return { ...result, skipped: result.skipped + (diffs.length - verified.length) }
  }

  /** 读取当前根会话待确认的子代理建议数量与脱敏预览。 */
  @Remote listPendingSubagentProposals(
    agent: Agent, signal: AbortSignal,
  ): Promise<{ readonly count: number; readonly previews: readonly { readonly id: string; readonly text: string }[] }> {
    return resolvedCall(() => {
      this.control(agent, signal); const pending = this.store.listPendingSubagentProposals(agent.session.id)
      const previews = pending.slice(0, 6).map(row => ({ id: row.proposalId, text: this.parseSubagentPreviewText(row.payloadJson) }))
      return { count: pending.length, previews }
    })
  }

  /** 忽略当前根会话待处理的子代理建议。 */
  @Remote dismissSubagentProposals(agent: Agent, signal: AbortSignal): Promise<{ readonly dismissed: number }> {
    return resolvedCall(() => {
      this.control(agent, signal); return { dismissed: this.store.dismissSubagentProposals(agent.session.id) }
    })
  }

  /** 手动结算当前根会话待处理的子代理提案箱 Outbox。 */
  @Remote settleSubagentProposals(
    agent: Agent, signal: AbortSignal,
  ): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
    const { combined, view } = this.control(agent, signal); return this.store.settleSubagentProposals(agent.session.id, view, combined)
  }

  /** 桥接交互实验台 `avenlo/explain-reaction`（顿悟/困惑）进入学习记忆与 FSRS-6。 */
  @Remote async recordExplainReaction(
    agent: Agent,
    payload: { readonly kind: 'aha' | 'confused'; readonly topic?: string; readonly title?: string; readonly detail?: string },
    signal: AbortSignal,
  ): Promise<{ readonly updatedRecordId?: MemoryId; readonly queuedCue: boolean }> {
    const { combined, view } = this.control(agent, signal)
    const label = (payload.title ?? payload.topic ?? '').trim()
    if (label.length === 0) return { queuedCue: false }
    const q = label.toLocaleLowerCase()
    const existing = this.store.listApproved(view).find(row => row.domain === 'study'
      && (row.topic?.toLocaleLowerCase() === q || (q.length >= 3 && row.text.toLocaleLowerCase().includes(q))))
    if (existing !== undefined) {
      await this.store.recordStudyReview(existing.id, payload.kind === 'aha' ? 3 : 1, view, combined)
      return { updatedRecordId: existing.id, queuedCue: false }
    }
    const suffix = payload.detail ? `（${payload.detail.slice(0, 60)}）` : ''
    const text = payload.kind === 'aha' ? `已初步理解 ${label}${suffix}，待后续间隔复测巩固` : `对 ${label} 存在薄弱理解或卡点${suffix}`
    refuseSecrets(label); refuseDeniedWrite(label)
    if (payload.detail !== undefined) { refuseSecrets(payload.detail); refuseDeniedWrite(payload.detail) }
    const written = await this.store.remember({
      category: 'user_fact', text, scope: { kind: 'global' }, domain: 'study',
      kind: payload.kind === 'confused' ? 'weak_concept' : 'template',
      topic: label.slice(0, 48), mastery: payload.kind === 'confused' ? 'weak' : 'reviewing', trustTier: 'T1_CONFIRMED',
      source: { sessionId: agent.session.id, seqs: [], detail: payload.kind === 'aha' ? '交互实验台顿悟反馈' : '交互实验台困惑反馈', nature: 'reported' },
    }, view, combined, { approval: 'explain-reaction' })
    return { ...pickDefined({ updatedRecordId: written.record?.id }), queuedCue: written.state === 'draft' }
  }

  /** 手动触发后台向量索引预热。 */
  @Remote warmVectors(signal: AbortSignal): Promise<{ readonly warmed: number; readonly skipped: boolean }> {
    return this.store.warmVectorsAsync(this.ownerControl(signal), 32)
  }

  /** 会话侧只读记忆健康与抗腐化审计。 */
  @Remote inspectHealth(agent: Agent, signal: AbortSignal): Promise<MemoryHealthReport> {
    return resolvedCall(() => { const { combined, view } = this.control(agent, signal); return this.runHealth(combined, view) }) }
  /** Owner 全局视角只读记忆健康与抗腐化审计。 */
  @Remote inspectOwnerHealth(signal: AbortSignal): Promise<MemoryHealthReport> {
    return resolvedCall(() => this.runHealth(this.ownerControl(signal))) }
  /** 会话侧执行 Auto-Dream 2.0 安全维护，幂等暂存可审阅合并草稿。 */
  @Remote runDreamHygiene(agent: Agent, signal: AbortSignal): Promise<MemoryDreamHygieneResult> {
    return resolvedCall(() => { const { combined, view } = this.control(agent, signal); return this.runDream(combined, view) }) }
  /** Owner 全局视角执行 Auto-Dream 2.0 安全维护。 */
  @Remote runOwnerDreamHygiene(signal: AbortSignal): Promise<MemoryDreamHygieneResult> {
    return resolvedCall(() => this.runDream(this.ownerControl(signal))) }
  /** 读取当前根会话临时记忆策略。 */
  @Remote getSessionPolicy(agent: Agent, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    return resolvedCall(() => this.store.getSessionPolicy(this.control(agent, signal).view.sessionId)) }
  /** 切换当前根会话临时记忆滤镜模式。 */
  @Remote setSessionLens(agent: Agent, lens: SessionMemoryLens, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    return resolvedCall(() => this.store.setSessionLens(this.control(agent, signal).view.sessionId, lens)) }
  /** 在当前会话临时忽略指定记忆条目。 */
  @Remote muteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    return resolvedCall(() => this.store.muteRecordForSession(this.control(agent, signal).view.sessionId, id)) }
  /** 恢复当前会话中被临时忽略的记忆条目。 */
  @Remote unmuteRecordForSession(agent: Agent, id: MemoryId, signal: AbortSignal): Promise<SessionMemoryPolicy> {
    return resolvedCall(() => this.store.unmuteRecordForSession(this.control(agent, signal).view.sessionId, id)) }
  @Remote listProspectiveTriggers(
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger[]> {
    return this.runOwnerCall(signal, () => this.store.v3.listProspectiveTriggers(workspaceId))
  }

  @Remote addProspectiveTrigger(
    input: CreateProspectiveTriggerInput,
    workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger> {
    const ws = input.workspaceId === undefined && workspaceId ? { workspaceId } : {}
    return this.runOwnerCall(signal, () => this.store.v3.addProspectiveTrigger({ ...input, ...ws }))
  }

  @Remote resolveProspectiveTrigger(
    id: string,
    _workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger | undefined> {
    return this.runOwnerCall(signal, () => this.store.v3.resolveProspectiveTrigger(id))
  }

  @Remote snoozeProspectiveTrigger(
    id: string,
    snoozeUntil: string,
    _workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<ProspectiveTrigger | undefined> {
    return this.runOwnerCall(signal, () => this.store.v3.snoozeProspectiveTrigger(id, snoozeUntil))
  }

  @Remote removeProspectiveTrigger(
    id: string,
    _workspaceId: string | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.runOwnerCall(signal, () => this.store.v3.removeProspectiveTrigger(id))
  }

  @Remote dismissRippleAlert(
    alertId: string,
    targetRecordId: MemoryId | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.runOwnerCall(signal, async () => {
      const ok = this.store.v3.dismissRippleAlert(alertId, targetRecordId)
      await this.store.v3.flushDismissals()
      return ok
    })
  }

  @Remote resolveConflictPair(
    olderId: MemoryId,
    newerId: MemoryId,
    action: ConflictArbitrationAction,
    signal: AbortSignal,
  ): Promise<ResolveConflictResult> {
    return resolvedCall(() => this.store.resolveConflictPair(olderId, newerId, action, this.ownerControl(signal)))
  }
}

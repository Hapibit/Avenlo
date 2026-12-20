/** JSON 文件边界的完整校验；错误文件不会被当作空库覆盖。 */
import { readFile } from 'node:fs/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import {
  BELIEF_MAX_CONDITION_BYTES,
  BELIEF_MAX_CONDITIONS,
  BELIEF_MAX_CONFIDENCE,
  BELIEF_MIN_CONFIDENCE,
} from './belief-engine.ts'
import { isErrorCode, isPlainRecord, pickDefined } from './internal-helpers.ts'
import type {
  ApprovalRecord,
  MemoryBeliefState,
  MemoryCategory,
  MemoryContextCondition,
  MemoryDomain,
  MemoryDraft,
  MemoryEvolution,
  MemoryFsrsState,
  MemoryId,
  MemoryKind,
  MemoryMastery,
  MemoryRecord,
  MemoryReusableKind,
  MemoryScope,
  MemorySessionSource,
  MemorySource,
  MemoryTier,
  MemoryTrustTier,
  ProceduralSkillSpec,
  RecentNote,
} from './types.ts'
import {
  MEMORY_CONTEXT_CONDITIONS,
  MEMORY_DOMAINS,
  MEMORY_KINDS,
  MEMORY_MASTERIES,
  MEMORY_REUSABLE_KINDS,
  MEMORY_TIERS,
  MEMORY_TRUST_TIERS,
} from './types.ts'

/** 长期真源兼容读取format1/2；新写入使用2，近期文件独立保持1。 */
export interface MemoryDocument {
  format: 1 | 2
  drafts: MemoryDraft[]
  records: MemoryRecord[]
  approvals: ApprovalRecord[]
  evolutions: MemoryEvolution[]
  cautious: boolean
}
/** format1近期要点文件，不复制整段会话。 */
export interface RecentDocument { format: 1; notes: RecentNote[] }

function object(value: unknown): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new Error('memory: invalid JSON object')
  return value
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('memory: invalid JSON array')
  return value
}
function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('memory: invalid nonempty string')
  return value
}
function boundedString(value: unknown, maxBytes: number): string {
  const result = string(value)
  if (Buffer.byteLength(result) > maxBytes) throw new Error(`memory: durable text exceeds ${maxBytes} bytes`)
  return result
}
/** 在JSON边界验证非空稳定身份，不生成或猜测身份。
 * @param value - 来自模型参数或文件 JSON 的待校验值。
 * @returns 已验证的非空稳定记忆身份。
 */
export function memoryId(value: unknown): MemoryId { return string(value) as MemoryId }
function ids(value: unknown): MemoryId[] { return array(value).map(memoryId) }
function timestamp(value: unknown): string {
  const text = string(value)
  const date = new Date(text)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== text) throw new Error('memory: invalid ISO timestamp')
  return text
}
/** 严格解析持久范围；旧格式缺省由调用方明确转为 global。
 * @param value - 来自模型参数或文件 JSON 的待校验值。
 * @returns 经过校验且保留真实身份的可见范围。
 */
export function parseScope(value: unknown): MemoryScope {
  const raw = object(value)
  if (raw.kind === 'global') return { kind: 'global' }
  if (raw.kind === 'workspace') return { kind: 'workspace', workspaceId: string(raw.workspaceId) as WorkspaceId }
  if (raw.kind === 'session') return { kind: 'session', sessionId: SessionId(string(raw.sessionId)) }
  throw new Error('memory: invalid scope')
}
function sequences(value: unknown): number[] {
  return array(value).map((item) => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) throw new Error('memory: invalid source sequence')
    return item
  })
}
function source(value: unknown): MemorySource {
  const raw = object(value)
  if (raw.kind === 'owner-ui') {
    if (raw.nature !== 'reported' || raw.sessionId !== undefined || raw.seqs !== undefined) throw new Error('memory: invalid owner source')
    return { kind: 'owner-ui', operationId: string(raw.operationId), detail: boundedString(raw.detail, 1024), nature: 'reported' }
  }
  if (raw.kind === 'subagent-proposal') {
    if (raw.nature !== 'reported' && raw.nature !== 'observed') throw new Error('memory: invalid subagent proposal nature')
    const baseCommitSeq = raw.baseCommitSeq
    if (typeof baseCommitSeq !== 'number' || !Number.isSafeInteger(baseCommitSeq) || baseCommitSeq < 0) {
      throw new Error('memory: invalid subagent proposal baseCommitSeq')
    }
    return {
      kind: 'subagent-proposal',
      rootSessionId: SessionId(string(raw.rootSessionId)),
      subagentSessionId: SessionId(string(raw.subagentSessionId)),
      proposalId: string(raw.proposalId),
      baseCommitSeq,
      detail: boundedString(raw.detail, 1024),
      nature: raw.nature,
      ...pickDefined({
        evidenceRefs: raw.evidenceRefs === undefined ? undefined : boundedStringList(raw.evidenceRefs, 16, 256),
        taintedByExternal: typeof raw.taintedByExternal === 'boolean' ? raw.taintedByExternal : undefined,
      }),
    }
  }
  if (raw.kind !== undefined && raw.kind !== 'session') throw new Error('memory: invalid source kind')
  const nature = raw.nature
  if (nature !== 'reported' && nature !== 'observed' && nature !== 'fictional') throw new Error('memory: invalid source nature')
  return { sessionId: SessionId(string(raw.sessionId)), seqs: sequences(raw.seqs), detail: boundedString(raw.detail, 1024), nature }
}
function oneOf<const T extends string>(value: unknown, allowed: readonly T[], errMsg: string): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) throw new Error(errMsg)
  return value as T
}
const category = (v: unknown): MemoryCategory => oneOf(v, ['user_fact', 'ai_background', 'shared_experience'], 'memory: invalid category')
const domain = (v: unknown): MemoryDomain => oneOf(v, MEMORY_DOMAINS, 'memory: invalid domain')
const kind = (v: unknown): MemoryKind => oneOf(v, MEMORY_KINDS, 'memory: invalid memory kind')
const mastery = (v: unknown): MemoryMastery => oneOf(v, MEMORY_MASTERIES, 'memory: invalid mastery')
const trustTier = (v: unknown): MemoryTrustTier => oneOf(v, MEMORY_TRUST_TIERS, 'memory: invalid trustTier')
const contextCondition = (v: unknown): MemoryContextCondition => oneOf(v, MEMORY_CONTEXT_CONDITIONS, 'memory: invalid contextCondition')
const memoryTier = (v: unknown): MemoryTier => oneOf(v, MEMORY_TIERS, 'memory: invalid tier')
const reusableKind = (v: unknown): MemoryReusableKind => oneOf(v, MEMORY_REUSABLE_KINDS, 'memory: invalid reusableKind')
function fsrsState(value: unknown): MemoryFsrsState {
  const raw = object(value)
  const num = (v: unknown, field: string) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`memory: invalid fsrs.${field}`)
    return v
  }
  const int = (v: unknown, field: string) => {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`memory: invalid fsrs.${field}`)
    return v
  }
  return {
    difficulty: num(raw.difficulty, 'difficulty'),
    stabilityDays: num(raw.stabilityDays, 'stabilityDays'),
    lastReviewedAt: timestamp(raw.lastReviewedAt),
    nextReviewAt: timestamp(raw.nextReviewAt),
    reps: int(raw.reps, 'reps'),
    lapses: int(raw.lapses, 'lapses'),
    verifiedIntervals: int(raw.verifiedIntervals, 'verifiedIntervals'),
  }
}
function boundedStringList(value: unknown, maxItems: number, maxItemBytes: number): string[] {
  const list = array(value)
  if (list.length > maxItems) throw new Error(`memory: list exceeds ${maxItems} items`)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const clean = boundedString(item, maxItemBytes).trim()
    if (clean.length === 0 || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}
/**
 * 严格校验并规范化程序性技能卡（steps 1–8 条，pitfallCues 最多 6 条，outcome 严格枚举）。
 * @param value - 来自提案或持久 JSON 的待校验技能对象。
 * @returns 校验通过的有界 {@link ProceduralSkillSpec} 副本。
 */
export function parseProceduralSkillSpec(value: unknown): ProceduralSkillSpec {
  const raw = object(value)
  const goal = boundedString(raw.goal, 256).trim()
  if (goal.length === 0) throw new Error('memory: invalid proceduralSkill.goal')
  const applicability = raw.applicability === undefined ? undefined : boundedString(raw.applicability, 256).trim()
  if (raw.applicability !== undefined && applicability === '') {
    throw new Error('memory: invalid proceduralSkill.applicability')
  }
  const steps = boundedStringList(raw.steps, 8, 256)
  if (steps.length === 0) throw new Error('memory: proceduralSkill.steps must contain 1–8 items')
  const pitfallCues = raw.pitfallCues === undefined ? undefined : boundedStringList(raw.pitfallCues, 6, 256)
  const outcome = raw.outcome
  if (outcome !== 'success' && outcome !== 'failure_recovery') {
    throw new Error('memory: invalid proceduralSkill.outcome')
  }
  return {
    goal,
    steps,
    outcome,
    ...pickDefined({
      applicability,
      pitfallCues: pitfallCues !== undefined && pitfallCues.length > 0 ? pitfallCues : undefined,
    }),
  }
}

/**
 * 严格校验并规范化 Hindsight 风格 0-LLM 演化信念状态（置信度、正反证据与适用条件）。
 * @param value - 来自提案或持久 JSON 的待校验信念状态对象。
 * @returns 校验通过的有界 {@link MemoryBeliefState} 副本。
 */
export function parseBeliefState(value: unknown): MemoryBeliefState {
  const raw = object(value)
  if (
    typeof raw.confidence !== 'number'
    || !Number.isFinite(raw.confidence)
    || raw.confidence < BELIEF_MIN_CONFIDENCE
    || raw.confidence > BELIEF_MAX_CONFIDENCE
  ) {
    throw new Error('memory: invalid beliefState.confidence')
  }
  if (
    typeof raw.supportingEvidence !== 'number'
    || !Number.isFinite(raw.supportingEvidence)
    || raw.supportingEvidence < 0
  ) {
    throw new Error('memory: invalid beliefState.supportingEvidence')
  }
  if (
    typeof raw.refutingEvidence !== 'number'
    || !Number.isFinite(raw.refutingEvidence)
    || raw.refutingEvidence < 0
  ) {
    throw new Error('memory: invalid beliefState.refutingEvidence')
  }
  const conditions = raw.conditions === undefined
    ? undefined
    : boundedStringList(raw.conditions, BELIEF_MAX_CONDITIONS, BELIEF_MAX_CONDITION_BYTES)
  const updatedAt = raw.updatedAt === undefined ? undefined : timestamp(raw.updatedAt)
  return {
    confidence: Math.round(raw.confidence * 10_000) / 10_000,
    supportingEvidence: Math.round(raw.supportingEvidence * 100) / 100,
    refutingEvidence: Math.round(raw.refutingEvidence * 100) / 100,
    ...pickDefined({
      conditions: conditions !== undefined && conditions.length > 0 ? conditions : undefined,
      updatedAt,
    }),
  }
}
const VALID_DRAFT_REASONS = new Set([
  'sensitive', 'conflict', 'scope-upgrade', 'unverified-paraphrase', 'cautious',
  'concurrent-conflict', 'subagent-proposal', 'oscillation-frozen', 'tool-derived', 'dream-hygiene',
])
function draft(value: unknown): MemoryDraft {
  const raw = object(value)
  const draftReason = typeof raw.draftReason === 'string' && VALID_DRAFT_REASONS.has(raw.draftReason)
    ? raw.draftReason as MemoryDraft['draftReason']
    : undefined
  return {
    id: memoryId(raw.id), category: category(raw.category), text: boundedString(raw.text, 4096),
    source: source(raw.source), createdAt: timestamp(raw.createdAt),
    ...pickDefined({
      replaces: raw.replaces === undefined ? undefined : memoryId(raw.replaces),
      derivedFrom: raw.derivedFrom === undefined ? undefined : ids(raw.derivedFrom),
      merge: raw.merge === undefined ? undefined : ids(raw.merge),
      scope: raw.scope === undefined ? undefined : parseScope(raw.scope),
      expiresAt: raw.expiresAt === undefined ? undefined : timestamp(raw.expiresAt),
      domain: raw.domain === undefined ? undefined : domain(raw.domain),
      kind: raw.kind === undefined ? undefined : kind(raw.kind),
      topic: raw.topic === undefined ? undefined : boundedString(raw.topic, 128),
      mastery: raw.mastery === undefined ? undefined : mastery(raw.mastery),
      tags: raw.tags === undefined ? undefined : boundedStringList(raw.tags, 16, 64),
      globs: raw.globs === undefined ? undefined : boundedStringList(raw.globs, 16, 128),
      anchoredPaths: raw.anchoredPaths === undefined ? undefined : boundedStringList(raw.anchoredPaths, 16, 256),
      artifactRef: raw.artifactRef === undefined ? undefined : boundedString(raw.artifactRef, 512),
      facets: raw.facets === undefined ? undefined : boundedStringList(raw.facets, 12, 64),
      contextCondition: raw.contextCondition === undefined ? undefined : contextCondition(raw.contextCondition),
      trustTier: raw.trustTier === undefined ? undefined : trustTier(raw.trustTier),
      slotKey: raw.slotKey === undefined ? undefined : boundedString(raw.slotKey, 128),
      transferability: raw.transferability === 'portable' || raw.transferability === 'workspace_bound' ? raw.transferability : undefined,
      bodyRef: raw.bodyRef === undefined ? undefined : boundedString(raw.bodyRef, 256),
      bodySha256: raw.bodySha256 === undefined ? undefined : boundedString(raw.bodySha256, 64),
      fsrs: raw.fsrs === undefined ? undefined : fsrsState(raw.fsrs),
      proceduralSkill: raw.proceduralSkill === undefined ? undefined : parseProceduralSkillSpec(raw.proceduralSkill),
      beliefState: raw.beliefState === undefined ? undefined : parseBeliefState(raw.beliefState),
      draftReason,
      effectClosureHash: raw.effectClosureHash === undefined ? undefined : boundedString(raw.effectClosureHash, 64),
      conflictPeerIds: raw.conflictPeerIds === undefined ? undefined : ids(raw.conflictPeerIds),
      scene: raw.scene === undefined ? undefined : boundedString(raw.scene, 128),
      occurredFrom: raw.occurredFrom === undefined ? undefined : timestamp(raw.occurredFrom),
      occurredTo: raw.occurredTo === undefined ? undefined : timestamp(raw.occurredTo),
      tier: raw.tier === undefined ? undefined : memoryTier(raw.tier),
      reusableKind: raw.reusableKind === undefined ? undefined : reusableKind(raw.reusableKind),
      reuseCount: typeof raw.reuseCount === 'number' && Number.isSafeInteger(raw.reuseCount) && raw.reuseCount >= 0 ? raw.reuseCount : undefined,
      valueScore: typeof raw.valueScore === 'number' && Number.isFinite(raw.valueScore) && raw.valueScore >= 0 && raw.valueScore <= 100
        ? Math.round(raw.valueScore * 100) / 100
        : undefined,
      sourceIds: raw.sourceIds === undefined ? undefined : ids(raw.sourceIds),
      conflictGroupId: raw.conflictGroupId === undefined ? undefined : boundedString(raw.conflictGroupId, 128),
      evolutionIntent: raw.evolutionIntent === 'change' || raw.evolutionIntent === 'correct'
        ? raw.evolutionIntent
        : undefined,
    }),
  }
}
function record(value: unknown): MemoryRecord {
  const raw = object(value)
  const status = raw.status
  if (
    status !== 'active' && status !== 'superseded' && status !== 'deleted'
    && status !== 'invalidated' && status !== 'expired'
    && status !== 'needs_reverify' && status !== 'stale_suspect'
  ) throw new Error('memory: invalid record status')
  const parsed = draft(raw)
  const useCount = raw.useCount === undefined ? 0 : raw.useCount
  if (typeof useCount !== 'number' || !Number.isSafeInteger(useCount) || useCount < 0) throw new Error('memory: invalid usage count')
  const serialNo = typeof raw.serialNo === 'number' && Number.isSafeInteger(raw.serialNo) && raw.serialNo >= 0 ? raw.serialNo : undefined
  return {
    ...parsed, scope: raw.scope === undefined ? { kind: 'global' } : parseScope(raw.scope),
    useCount, lastUsedAt: raw.lastUsedAt === undefined ? parsed.createdAt : timestamp(raw.lastUsedAt),
    factId: memoryId(raw.factId), status, approvedBy: string(raw.approvedBy),
    ...pickDefined({
      historyFrom: raw.historyFrom === undefined ? undefined : ids(raw.historyFrom),
      supersededBy: raw.supersededBy === undefined ? undefined : memoryId(raw.supersededBy),
      invalidatedBy: raw.invalidatedBy === undefined ? undefined : memoryId(raw.invalidatedBy),
      serialNo,
      validFrom: raw.validFrom === undefined ? undefined : timestamp(raw.validFrom),
      validTo: raw.validTo === undefined ? undefined : timestamp(raw.validTo),
      supersededAt: raw.supersededAt === undefined ? undefined : timestamp(raw.supersededAt),
      txId: raw.txId === undefined ? undefined : boundedString(raw.txId, 64),
    }),
  }
}
function evolution(value: unknown): MemoryEvolution {
  const raw = object(value), kind = raw.kind
  if (kind !== 'replace' && kind !== 'merge' && kind !== 'expire' && kind !== 'undo') throw new Error('memory: invalid evolution kind')
  return {
    id: string(raw.id), at: timestamp(raw.at), kind, oldIds: ids(raw.oldIds), newIds: ids(raw.newIds),
    summary: boundedString(raw.summary, 4096), before: array(raw.before).map(record), guards: array(raw.guards).map(record),
    ...pickDefined({ undoOf: raw.undoOf === undefined ? undefined : string(raw.undoOf) }),
  }
}
function approval(value: unknown): ApprovalRecord {
  const raw = object(value)
  return { id: string(raw.id), at: string(raw.at), drafts: array(raw.drafts).map(draft),
    approve: ids(raw.approve), reject: ids(raw.reject) }
}
function sessionSource(value: unknown): MemorySessionSource {
  const parsed = source(value)
  if (parsed.kind === 'owner-ui' || parsed.kind === 'subagent-proposal') throw new Error('memory: recent requires Session source')
  return parsed
}
function note(value: unknown): RecentNote {
  const raw = object(value)
  const sharing = raw.sharing
  if (sharing !== 'session' && sharing !== 'shared') throw new Error('memory: invalid recent sharing')
  return {
    id: string(raw.id), at: string(raw.at), text: boundedString(raw.text, 4096), source: sessionSource(raw.source), sharing,
    shadowedSeqs: sequences(raw.shadowedSeqs),
    ...pickDefined({
      workspaceId: raw.workspaceId === undefined ? undefined : string(raw.workspaceId),
      memoryIds: raw.memoryIds === undefined ? undefined : ids(raw.memoryIds),
    }),
  }
}
function format(value: unknown): Record<string, unknown> {
  const raw = object(value)
  if (raw.format !== 1) throw new Error('memory: unsupported file format')
  return raw
}
/** 校验长期库，保留失效链和批准时展示的内容。
 * @param value - 来自模型参数或文件 JSON 的待校验值。
 * @returns 补齐旧格式默认值的完整长期文档。
 */
export function parseMemories(value: unknown): MemoryDocument {
  const raw = object(value)
  if (raw.format !== 1 && raw.format !== 2) throw new Error('memory: unsupported file format')
  if (raw.cautious !== undefined && typeof raw.cautious !== 'boolean') throw new Error('memory: invalid cautious mode')
  const result: MemoryDocument = { format: raw.format, drafts: array(raw.drafts).map(draft),
    records: array(raw.records).map(record), approvals: array(raw.approvals).map(approval),
    evolutions: raw.evolutions === undefined ? [] : array(raw.evolutions).map(evolution), cautious: raw.cautious === true }
  if (raw.format === 1 && [...result.drafts, ...result.records, ...result.approvals.flatMap(r => r.drafts), ...result.evolutions.flatMap(r => [...r.before, ...r.guards])].some(r => r.source.kind === 'owner-ui')) throw new Error('memory: owner source requires format2')
  const all = [...result.drafts, ...result.records].map(item => item.id)
  if (new Set(all).size !== all.length) throw new Error('memory: duplicate durable identity')
  return result
}
/** 校验近期事件，不把缺失字段静默降级成公开记录。
 * @param value - 来自模型参数或文件 JSON 的待校验值。
 * @returns 字段合法的近期文档。
 */
export function parseRecent(value: unknown): RecentDocument {
  const raw = format(value)
  return { format: 1, notes: array(raw.notes).map(note) }
}
const TRANSIENT_WINDOWS_READ_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'UNKNOWN'])
const READ_DOCUMENT_RETRY_DELAYS_MS = [10, 25, 50] as const

function isTransientWindowsReadError(error: unknown): boolean {
  for (const code of TRANSIENT_WINDOWS_READ_ERROR_CODES) {
    if (isErrorCode(error, code)) return true
  }
  return false
}

/** 只有首次不存在可创建空库；损坏、权限及 IO 错误向上传递；Windows 原子替换瞬态读锁最多退避重试 3 次。
 * @param path - 领域拥有者的本地持久文件路径。
 * @param parse - 完整文件解析器，字段错误必须上抛。
 * @param empty - 仅文件首次不存在时的初值工厂。
 * @returns 解析后的文档或仅首次缺文件的初值。
 */
export async function readDocument<T>(path: string, parse: (value: unknown) => T, empty: () => T): Promise<T> {
  let text: string
  for (let attempt = 0; ; attempt += 1) {
    try {
      text = await readFile(path, 'utf8')
      break
    } catch (error) {
      if (isErrorCode(error, 'ENOENT')) return empty()
      const delayMs = READ_DOCUMENT_RETRY_DELAYS_MS[attempt]
      if (delayMs !== undefined && isTransientWindowsReadError(error)) {
        await new Promise(resolve => setTimeout(resolve, delayMs))
        continue
      }
      throw error
    }
  }
  const value: unknown = JSON.parse(text)
  return parse(value)
}

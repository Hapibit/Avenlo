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
  MemoryScope,
  MemorySessionSource,
  MemorySource,
  MemoryTrustTier,
  ProceduralSkillSpec,
  RecentNote,
} from './types.ts'
import {
  MEMORY_CONTEXT_CONDITIONS,
  MEMORY_DOMAINS,
  MEMORY_KINDS,
  MEMORY_MASTERIES,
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
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('memory: invalid JSON object')
  return value as Record<string, unknown>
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
      ...raw.evidenceRefs === undefined ? {} : { evidenceRefs: boundedStringList(raw.evidenceRefs, 16, 256) },
      ...typeof raw.taintedByExternal === 'boolean' ? { taintedByExternal: raw.taintedByExternal } : {},
    }
  }
  if (raw.kind !== undefined && raw.kind !== 'session') throw new Error('memory: invalid source kind')
  const nature = raw.nature
  if (nature !== 'reported' && nature !== 'observed' && nature !== 'fictional') throw new Error('memory: invalid source nature')
  return { sessionId: SessionId(string(raw.sessionId)), seqs: sequences(raw.seqs), detail: boundedString(raw.detail, 1024), nature }
}
function category(value: unknown): MemoryCategory {
  if (value !== 'user_fact' && value !== 'ai_background' && value !== 'shared_experience') throw new Error('memory: invalid category')
  return value
}
function domain(value: unknown): MemoryDomain {
  if (typeof value !== 'string' || !(MEMORY_DOMAINS as readonly string[]).includes(value)) throw new Error('memory: invalid domain')
  return value as MemoryDomain
}
function kind(value: unknown): MemoryKind {
  if (typeof value !== 'string' || !(MEMORY_KINDS as readonly string[]).includes(value)) throw new Error('memory: invalid memory kind')
  return value as MemoryKind
}
function mastery(value: unknown): MemoryMastery {
  if (typeof value !== 'string' || !(MEMORY_MASTERIES as readonly string[]).includes(value)) throw new Error('memory: invalid mastery')
  return value as MemoryMastery
}
function trustTier(value: unknown): MemoryTrustTier {
  if (typeof value !== 'string' || !(MEMORY_TRUST_TIERS as readonly string[]).includes(value)) throw new Error('memory: invalid trustTier')
  return value as MemoryTrustTier
}
function contextCondition(value: unknown): MemoryContextCondition {
  if (typeof value !== 'string' || !(MEMORY_CONTEXT_CONDITIONS as readonly string[]).includes(value)) throw new Error('memory: invalid contextCondition')
  return value as MemoryContextCondition
}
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
    ...(applicability === undefined ? {} : { applicability }),
    steps,
    ...(pitfallCues === undefined || pitfallCues.length === 0 ? {} : { pitfallCues }),
    outcome,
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
    ...(conditions === undefined || conditions.length === 0 ? {} : { conditions }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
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
    ...raw.replaces === undefined ? {} : { replaces: memoryId(raw.replaces) },
    ...raw.derivedFrom === undefined ? {} : { derivedFrom: ids(raw.derivedFrom) },
    ...raw.merge === undefined ? {} : { merge: ids(raw.merge) },
    ...raw.scope === undefined ? {} : { scope: parseScope(raw.scope) },
    ...raw.expiresAt === undefined ? {} : { expiresAt: timestamp(raw.expiresAt) },
    ...raw.domain === undefined ? {} : { domain: domain(raw.domain) },
    ...raw.kind === undefined ? {} : { kind: kind(raw.kind) },
    ...raw.topic === undefined ? {} : { topic: boundedString(raw.topic, 128) },
    ...raw.mastery === undefined ? {} : { mastery: mastery(raw.mastery) },
    ...raw.tags === undefined ? {} : { tags: boundedStringList(raw.tags, 16, 64) },
    ...raw.globs === undefined ? {} : { globs: boundedStringList(raw.globs, 16, 128) },
    ...raw.anchoredPaths === undefined ? {} : { anchoredPaths: boundedStringList(raw.anchoredPaths, 16, 256) },
    ...raw.artifactRef === undefined ? {} : { artifactRef: boundedString(raw.artifactRef, 512) },
    ...raw.facets === undefined ? {} : { facets: boundedStringList(raw.facets, 12, 64) },
    ...raw.contextCondition === undefined ? {} : { contextCondition: contextCondition(raw.contextCondition) },
    ...raw.trustTier === undefined ? {} : { trustTier: trustTier(raw.trustTier) },
    ...raw.slotKey === undefined ? {} : { slotKey: boundedString(raw.slotKey, 128) },
    ...(raw.transferability === 'portable' || raw.transferability === 'workspace_bound' ? { transferability: raw.transferability } : {}),
    ...raw.bodyRef === undefined ? {} : { bodyRef: boundedString(raw.bodyRef, 256) },
    ...raw.bodySha256 === undefined ? {} : { bodySha256: boundedString(raw.bodySha256, 64) },
    ...raw.fsrs === undefined ? {} : { fsrs: fsrsState(raw.fsrs) },
    ...raw.proceduralSkill === undefined ? {} : { proceduralSkill: parseProceduralSkillSpec(raw.proceduralSkill) },
    ...raw.beliefState === undefined ? {} : { beliefState: parseBeliefState(raw.beliefState) },
    ...draftReason === undefined ? {} : { draftReason },
    ...raw.effectClosureHash === undefined ? {} : { effectClosureHash: boundedString(raw.effectClosureHash, 64) },
    ...raw.conflictPeerIds === undefined ? {} : { conflictPeerIds: ids(raw.conflictPeerIds) },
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
    ...raw.historyFrom === undefined ? {} : { historyFrom: ids(raw.historyFrom) },
    ...raw.supersededBy === undefined ? {} : { supersededBy: memoryId(raw.supersededBy) },
    ...raw.invalidatedBy === undefined ? {} : { invalidatedBy: memoryId(raw.invalidatedBy) },
    ...serialNo === undefined ? {} : { serialNo },
    ...raw.validFrom === undefined ? {} : { validFrom: timestamp(raw.validFrom) },
    ...raw.validTo === undefined ? {} : { validTo: timestamp(raw.validTo) },
    ...raw.txId === undefined ? {} : { txId: boundedString(raw.txId, 64) },
  }
}
function evolution(value: unknown): MemoryEvolution {
  const raw = object(value), kind = raw.kind
  if (kind !== 'replace' && kind !== 'merge' && kind !== 'expire' && kind !== 'undo') throw new Error('memory: invalid evolution kind')
  return { id: string(raw.id), at: timestamp(raw.at), kind, oldIds: ids(raw.oldIds), newIds: ids(raw.newIds),
    summary: boundedString(raw.summary, 4096), before: array(raw.before).map(record), guards: array(raw.guards).map(record),
    ...raw.undoOf === undefined ? {} : { undoOf: string(raw.undoOf) } }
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
    ...raw.workspaceId === undefined ? {} : { workspaceId: string(raw.workspaceId) },
    ...raw.memoryIds === undefined ? {} : { memoryIds: ids(raw.memoryIds) },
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
/** 只有首次不存在可创建空库；损坏、权限及 IO 错误向上传递。
 * @param path - 领域拥有者的本地持久文件路径。
 * @param parse - 完整文件解析器，字段错误必须上抛。
 * @param empty - 仅文件首次不存在时的初值工厂。
 * @returns 解析后的文档或仅首次缺文件的初值。
 */
export async function readDocument<T>(path: string, parse: (value: unknown) => T, empty: () => T): Promise<T> {
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return empty()
    throw error
  }
  const value: unknown = JSON.parse(text)
  return parse(value)
}

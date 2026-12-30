/** 记忆生命周期辅助模块：边界输入校验、子代理 Lead-Gate 结算规划/执行、遗忘清理与情景聚类草稿收集。 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import { consolidateEpisodicCluster } from './associative-consolidation.ts'
import { refuseDeniedWrite } from './authority.ts'
import { hasEquivalentPendingMergeDraft } from './dream-hygiene.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import { computeEpisodicEntityKeyHashes, type EpisodicTombstonePurgeCriteria } from './episodic-timeline.ts'
import { canonicalFact, contentRevision, needsSensitiveConfirmation, refuseSecrets, sameFact, visible as inScope } from './evolution.ts'
import { extractDeterministicSlotKey } from './slots.ts'
import { errorMessage, isPlainRecord, pickDefined } from './internal-helpers.ts'
import { scopeKeyOf } from './ops-log.ts'
import type { SubagentProposalRecord } from './runtime-db.ts'
import { copies, sameSource } from './store-context.ts'
import { isSessionSource, resolveComparableSlotKey } from './store-evolution.ts'
import type { DualDocCommitPlan } from './store-persistence-helpers.ts'
import { validateProposalMetadataFields } from './store-policy.ts'
import { sanitizeEvidenceRefs } from './subagent-bridge.ts'
import {
  MEMORY_DOMAINS, MEMORY_KINDS,
  type MemoryCategory, type MemoryDomain, type MemoryDraft, type MemoryId, type MemoryKind,
  type MemoryProposal, type MemoryRecord, type MemoryScope, type MemoryView, type MemoryWriteResult,
  type RecentNote,
} from './types.ts'
import { forgetAffected } from './validity.ts'

const DATE_ONLY_EXPIRY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u
const ALLOWED_MEMORY_CATEGORIES: readonly MemoryCategory[] = ['user_fact', 'ai_background', 'shared_experience']
const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return false
  }
  return true
}

const KIND_AUTHORITY_RANK: Readonly<Partial<Record<MemoryKind, number>>> = {
  feedback: 5,
  convention: 4,
  decision: 3,
  pitfall: 2,
}

/**
 * 将可选过期时间输入规范化为严格 ISO 时间戳：纯日期 `YYYY-MM-DD` 转为本地当天结束时刻（`23:59:59.999`）的完整 ISO 字符串；
 * 空白字符串归一为 `undefined`；无法构成真实日历日期（如 `2026-02-31`）或其它字符串保持原样交由严格 ISO 校验拒绝。
 * @param raw - 原始到期时间输入。
 * @returns 规范化后的 ISO 字符串或 `undefined`。
 */
export function normalizeMemoryExpiryInput(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const match = DATE_ONLY_EXPIRY_RE.exec(trimmed)
  if (match !== null) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const localEnd = new Date(year, month - 1, day, 23, 59, 59, 999)
    if (
      localEnd.getFullYear() !== year
      || localEnd.getMonth() !== month - 1
      || localEnd.getDate() !== day
    ) {
      return trimmed
    }
    return localEnd.toISOString()
  }
  return trimmed
}

/** 经边界严格校验后的导入/写入可选元数据。 */
export interface ValidatedMemoryMetadataInput {
  readonly domain?: MemoryDomain | undefined
  readonly kind?: MemoryKind | undefined
  readonly topic?: string | undefined
  readonly tags?: readonly string[] | undefined
  readonly pinned?: boolean | undefined
}

/**
 * 在写入或导入边界严格校验可选元数据（`domain`、`kind`、`topic`、`tags`、`pinned`），拒绝非法枚举、超长文本与密钥。
 * @param fields - 待校验的可选元数据字段。
 * @returns 通过边界校验与规范化的元数据对象。
 */
export function validateMemoryMetadataInput(fields: {
  readonly domain?: unknown
  readonly kind?: unknown
  readonly topic?: unknown
  readonly tags?: unknown
  readonly pinned?: unknown
}): ValidatedMemoryMetadataInput {
  let domain: MemoryDomain | undefined
  if (fields.domain !== undefined) {
    if (typeof fields.domain !== 'string' || !MEMORY_DOMAINS.includes(fields.domain as MemoryDomain)) {
      throw new Error('memory: invalid domain')
    }
    domain = fields.domain as MemoryDomain
  }
  let kind: MemoryKind | undefined
  if (fields.kind !== undefined) {
    if (typeof fields.kind !== 'string' || !MEMORY_KINDS.includes(fields.kind as MemoryKind)) {
      throw new Error('memory: invalid memory kind')
    }
    kind = fields.kind as MemoryKind
  }
  let topic: string | undefined
  if (fields.topic !== undefined) {
    if (typeof fields.topic !== 'string') throw new Error('memory: invalid topic')
    const trimmedTopic = fields.topic.trim()
    if (trimmedTopic.length > 0) topic = trimmedTopic
  }
  let tags: string[] | undefined
  if (fields.tags !== undefined) {
    if (!Array.isArray(fields.tags)) throw new Error('memory: invalid tags')
    const seen = new Set<string>()
    const normalizedTags: string[] = []
    for (const item of fields.tags) {
      if (typeof item !== 'string') throw new Error('memory: invalid tags')
      const clean = item.trim()
      if (clean.length === 0 || seen.has(clean)) continue
      seen.add(clean)
      normalizedTags.push(clean)
    }
    if (normalizedTags.length > 0) tags = normalizedTags
  }
  let pinned: boolean | undefined
  if (fields.pinned !== undefined) {
    if (typeof fields.pinned !== 'boolean') throw new Error('memory: invalid pinned flag')
    pinned = fields.pinned
  }
  validateProposalMetadataFields(pickDefined({ topic, tags }))
  return pickDefined({ domain, kind, topic, tags, pinned })
}

/** 子代理 Lead-Gate 结算规划中的单个去重提案条目。 */
export interface SubagentSettlementEntry {
  readonly proposal: MemoryProposal
  readonly sourceText: string
  readonly baseCommitSeq: number
  readonly proposalIds: readonly string[]
  readonly requiresReview: boolean
  readonly isSiblingConflict: boolean
  readonly draftReason?: MemoryDraft['draftReason']
}

/** 子代理 Lead-Gate 结算规划结果。 */
export interface SubagentSettlementPlan {
  readonly rejectedIds: readonly string[]
  readonly entries: readonly SubagentSettlementEntry[]
}

/**
 * 对待结算子代理提案执行纯确定性 Lead-Gate 规划：解析校验、凭据/拒写拦截、规范去重、权限升格、兄弟冲突检测与审核分流。
 * @param pending - 来自隔离提案箱的待结算原始子代理提案列表。
 * @param rootSessionId - 归属的根会话标识。
 * @param resolvedView - 已解析的根会话当前可见视图。
 * @returns 待拒绝提案 ID 列表与结构化待落盘提案条目列表。
 */
export function planSubagentSettlement(
  pending: readonly SubagentProposalRecord[],
  rootSessionId: SessionId,
  resolvedView: MemoryView,
): SubagentSettlementPlan {
  interface ParsedItem {
    readonly raw: SubagentProposalRecord
    readonly text: string
    readonly category: MemoryCategory
    readonly domain: MemoryDomain
    readonly kind: MemoryKind
    readonly topic?: string
    readonly evidenceRefs: readonly string[]
    readonly slotKey?: string
  }

  const rejectedIds: string[] = []
  const parsed: ParsedItem[] = []
  for (const item of pending) {
    if (item.workspaceId !== undefined && resolvedView.workspaceId !== undefined && item.workspaceId !== resolvedView.workspaceId) {
      rejectedIds.push(item.proposalId)
      continue
    }
    let rawBody: unknown
    try { rawBody = JSON.parse(item.payloadJson) } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) throw error
      rejectedIds.push(item.proposalId)
      continue
    }
    if (!isSafePlainRecord(rawBody)) { rejectedIds.push(item.proposalId); continue }
    const text = typeof rawBody.text === 'string' ? rawBody.text.trim() : ''
    if (text.length === 0 || Buffer.byteLength(text, 'utf8') > 4096) { rejectedIds.push(item.proposalId); continue }
    const rawCategory = rawBody.category
    if (
      rawCategory !== undefined
      && (typeof rawCategory !== 'string' || !ALLOWED_MEMORY_CATEGORIES.includes(rawCategory as MemoryCategory))
    ) {
      rejectedIds.push(item.proposalId)
      continue
    }
    const category: MemoryCategory = rawCategory === undefined ? 'user_fact' : (rawCategory as MemoryCategory)
    const rawTopic = rawBody.topic
    if (rawTopic !== undefined && typeof rawTopic !== 'string') {
      rejectedIds.push(item.proposalId)
      continue
    }
    const cleanTopic = rawTopic === undefined ? undefined : rawTopic.replaceAll(/[\x00-\x1f\x7f]/gu, '').trim()
    let validatedMeta: ValidatedMemoryMetadataInput
    try {
      refuseSecrets(text)
      refuseDeniedWrite(text)
      validatedMeta = validateMemoryMetadataInput({
        domain: rawBody.domain,
        kind: rawBody.kind,
        topic: cleanTopic,
      })
      if (validatedMeta.topic !== undefined) refuseDeniedWrite(validatedMeta.topic)
    } catch (error: unknown) {
      if (error instanceof TypeError || error instanceof ReferenceError) throw error
      rejectedIds.push(item.proposalId)
      continue
    }
    const domain = validatedMeta.domain ?? 'project'
    const kind = validatedMeta.kind ?? 'pitfall'
    const safeTopic = validatedMeta.topic
    parsed.push({
      raw: item, text, category, domain, kind,
      evidenceRefs: sanitizeEvidenceRefs(rawBody.evidenceRefs, 16),
      ...pickDefined({ topic: safeTopic, slotKey: extractDeterministicSlotKey(text, domain, kind) }),
    })
  }

  const kindAuthorityRank = (k: MemoryKind): number => KIND_AUTHORITY_RANK[k] ?? 1
  const byCanonical = new Map<string, ParsedItem[]>()
  for (const item of parsed) {
    const key = canonicalFact(item.text), list = byCanonical.get(key) ?? []
    list.push(item); byCanonical.set(key, list)
  }
  const deduped: { item: ParsedItem; allProposals: ParsedItem[] }[] = []
  for (const group of byCanonical.values()) {
    const first = group[0]
    if (first === undefined) continue
    const highestAuthority = [...group].sort((a, b) => kindAuthorityRank(b.kind) - kindAuthorityRank(a.kind))[0] ?? first
    deduped.push({ item: { ...first, kind: highestAuthority.kind }, allProposals: group })
  }
  const comparableSlotOf = (item: ParsedItem): string | undefined =>
    resolveComparableSlotKey({ text: item.text, domain: item.domain, slotKey: item.slotKey, source: { detail: 'subagent-proposal' } })
  const conflictingIndices = new Set<number>()
  for (let i = 0; i < deduped.length; i += 1) {
    const entryA = deduped[i]
    if (entryA === undefined) continue
    const a = entryA.item, canonA = canonicalFact(a.text), siblingSlotA = comparableSlotOf(a)
    for (let j = i + 1; j < deduped.length; j += 1) {
      const entryB = deduped[j]
      if (entryB === undefined) continue
      const b = entryB.item
      if (canonA === canonicalFact(b.text)) continue
      const siblingSlotB = comparableSlotOf(b)
      if ((siblingSlotA !== undefined && siblingSlotA === siblingSlotB) || sameFact(a.text, { text: b.text })) {
        conflictingIndices.add(i); conflictingIndices.add(j)
      }
    }
  }

  const targetScope: MemoryScope = resolvedView.workspaceId !== undefined
    ? { kind: 'workspace', workspaceId: resolvedView.workspaceId }
    : { kind: 'session', sessionId: resolvedView.sessionId }

  const entries: SubagentSettlementEntry[] = []
  for (let idx = 0; idx < deduped.length; idx += 1) {
    const current = deduped[idx]
    if (current === undefined) continue
    const { item, allProposals } = current
    const anyTainted = allProposals.some(p => p.raw.tainted || p.raw.trustTier === 'T3_UNTRUSTED')
    const mergedEvidence = sanitizeEvidenceRefs(allProposals.flatMap(p => p.evidenceRefs), 16)
    const isSiblingConflict = conflictingIndices.has(idx)
    const isHighAuthorityKind = allProposals.some(p => p.kind === 'feedback' || p.kind === 'convention' || p.kind === 'decision')
    const requiresReview = anyTainted || isSiblingConflict || isHighAuthorityKind
      || mergedEvidence.length === 0 || needsSensitiveConfirmation(item.text)

    const proposal: MemoryProposal = {
      category: item.category, text: item.text, scope: targetScope, domain: item.domain, kind: item.kind,
      trustTier: anyTainted ? 'T3_UNTRUSTED' : 'T2_CONSOLIDATED',
      ...pickDefined({ topic: item.topic, slotKey: item.slotKey }),
      source: {
        kind: 'subagent-proposal', rootSessionId, subagentSessionId: item.raw.subagentSessionId as SessionId,
        proposalId: item.raw.proposalId, baseCommitSeq: item.raw.baseCommitSeq,
        detail: `子代理提案（${String(allProposals.length)} 份来源）`, nature: 'reported',
        ...pickDefined({ evidenceRefs: mergedEvidence.length > 0 ? mergedEvidence : undefined }), taintedByExternal: anyTainted,
      },
    }
    let draftReason: MemoryDraft['draftReason'] | undefined
    if (requiresReview) {
      if (isSiblingConflict) draftReason = 'concurrent-conflict'
      else if (anyTainted) draftReason = 'tool-derived'
      else draftReason = 'subagent-proposal'
    }
    entries.push({
      proposal, sourceText: item.text, baseCommitSeq: item.raw.baseCommitSeq,
      proposalIds: allProposals.map(p => p.raw.proposalId), requiresReview, isSiblingConflict, ...pickDefined({ draftReason }),
    })
  }
  return { rejectedIds, entries }
}

/** Execute a deterministic {@link SubagentSettlementPlan} with conflict fallback and poison-pill isolation. */
export async function executeSubagentSettlementPlan(params: {
  readonly plan: SubagentSettlementPlan
  readonly signal?: AbortSignal
  readonly proposeDraft: (entry: SubagentSettlementEntry, reasonOverride?: MemoryDraft['draftReason']) => Promise<MemoryDraft>
  readonly commitDirect: (entry: SubagentSettlementEntry) => Promise<MemoryWriteResult>
  readonly markStatus: (proposalId: string, status: 'settled' | 'abstained' | 'rejected') => void
}): Promise<{ readonly committed: MemoryRecord[]; readonly drafts: MemoryDraft[]; readonly abstained: number }> {
  const { plan, signal, proposeDraft, commitDirect, markStatus } = params
  for (const rejectedId of plan.rejectedIds) markStatus(rejectedId, 'rejected')
  const committed: MemoryRecord[] = [], drafts: MemoryDraft[] = []
  let abstained = 0

  for (const entry of plan.entries) {
    try {
      if (entry.requiresReview) {
        drafts.push(await proposeDraft(entry))
        if (entry.isSiblingConflict) abstained += 1
        for (const proposalId of entry.proposalIds) markStatus(proposalId, entry.isSiblingConflict ? 'abstained' : 'settled')
      } else {
        const written = await commitDirect(entry)
        if (written.state === 'active' && written.record !== undefined) committed.push(written.record)
        else if (written.draft !== undefined) drafts.push(written.draft)
        for (const proposalId of entry.proposalIds) markStatus(proposalId, 'settled')
      }
    } catch (err) {
      if (signal?.aborted) throw err
      let effectiveMsg = errorMessage(err)
      if (!entry.requiresReview && /(?:存在冲突|演化目标)/u.test(effectiveMsg)) {
        try {
          drafts.push(await proposeDraft(entry, 'concurrent-conflict'))
          abstained += 1
          for (const proposalId of entry.proposalIds) markStatus(proposalId, 'abstained')
          continue
        } catch (fallbackErr) {
          if (signal?.aborted) throw fallbackErr
          effectiveMsg = errorMessage(fallbackErr)
        }
      }
      if (/(?:pending draft limit reached|EBUSY|EAGAIN|lock|timeout|timed out)/iu.test(effectiveMsg)) continue
      for (const proposalId of entry.proposalIds) markStatus(proposalId, 'rejected')
    }
  }
  return { committed, drafts, abstained }
}

/** 过滤近期要点，移除引用、源自或复述已遗忘记录的条目。 */
export function filterRecentNotesForForgotten(
  notes: readonly RecentNote[], affected: ReadonlySet<MemoryId>, forgotten: readonly MemoryRecord[],
  memories: MemoryDocument, boundNotes: (items: readonly RecentNote[], memories: MemoryDocument) => RecentNote[],
): RecentNote[] {
  return boundNotes(notes.filter(note =>
    !(note.memoryIds ?? []).some(id => affected.has(id))
    && !forgotten.some(record => sameSource(note.source, record.source) || copies(note.text, record.text)),
  ), memories)
}

/** 在文档上执行可见性校验、预期快照比对与遗忘/连带失效变更。 */
export function applyForgetInDocument(params: {
  readonly document: MemoryDocument
  readonly recentNotes: readonly RecentNote[]
  readonly ids: readonly MemoryId[]
  readonly expected?: readonly MemoryRecord[]
  readonly resolvedView?: MemoryView
  readonly boundNotes: (items: readonly RecentNote[], memories: MemoryDocument) => RecentNote[]
}): { readonly affected: Set<MemoryId>; readonly forgotten: MemoryRecord[]; readonly nextRecentNotes: RecentNote[] } {
  const { document, recentNotes, ids, expected, resolvedView, boundNotes } = params
  const recordById = new Map(document.records.map(row => [row.id, row]))
  if (resolvedView !== undefined && ids.some((id) => {
    const row = recordById.get(id)
    return row === undefined || !inScope(row.scope, resolvedView)
  })) throw new Error('memory: 忘记目标已不在当前可见范围。')
  if (expected !== undefined && expected.some((record) => {
    const row = recordById.get(record.id)
    return row === undefined || !isDeepStrictEqual(contentRevision(row), contentRevision(record))
  })) throw new Error('memory: 条目已变化，请重新确认忘记范围。')
  const { ids: affected, roots } = forgetAffected(document, ids), invalidator = ids[0]
  for (const record of document.records) {
    if (!affected.has(record.id)) continue
    record.status = roots.has(record.factId) ? 'deleted' : 'invalidated'
    if (invalidator !== undefined) record.invalidatedBy = invalidator
  }
  const forgotten = document.records.filter(record => affected.has(record.id))
  return { affected, forgotten, nextRecentNotes: filterRecentNotesForForgotten(recentNotes, affected, forgotten, document, boundNotes) }
}

/**
 * 从待遗忘记忆记录构造零明文情景清理条件（`memoryIds` + `sessionSeqs` + `entityKeyHashes` + `texts`），用于同事务关闭墓碑复活。
 * @param forgotten - 本次遗忘事务覆盖的记忆记录集合。
 * @returns 传入 `purgeBySessionSeqsOrEntityHashesInTx` 的清理条件。
 */
export function buildForgetEpisodicPurgeCriteria(forgotten: readonly MemoryRecord[]): EpisodicTombstonePurgeCriteria {
  const sessionSeqs: { readonly sessionId: string; readonly seqs: readonly number[] }[] = []
  const entityHashSet = new Set<string>(), texts: string[] = []
  for (const row of forgotten) {
    if (isSessionSource(row.source) && row.source.seqs.length > 0) {
      sessionSeqs.push({ sessionId: String(row.source.sessionId), seqs: row.source.seqs })
    }
    texts.push(row.text)
    for (const h of computeEpisodicEntityKeyHashes(row.text, pickDefined({ tags: row.tags, topic: row.topic }))) entityHashSet.add(h)
  }
  return {
    memoryIds: forgotten.map(r => r.id),
    ...(sessionSeqs.length > 0 ? { sessionSeqs } : {}),
    ...(entityHashSet.size > 0 ? { entityKeyHashes: [...entityHashSet] } : {}),
    ...(texts.length > 0 ? { texts } : {}),
  }
}

/**
 * 构建包含零明文 `cue`/`turn` 情景时间线级联清理的单事务遗忘提交计划。
 * @param params - 文档/近期快照、目标 ID、可选预期快照与可见视图及事务内回调。
 * @returns 可直接交由 `StorePersistenceEngine.runDualDocCommit` 执行的提交计划。
 */
export function buildForgetDualDocPlan(params: {
  readonly document: MemoryDocument
  readonly recent: RecentDocument
  readonly nextCommitSeqFor: (doc: MemoryDocument) => number
  readonly ids: readonly MemoryId[]
  readonly expected?: readonly MemoryRecord[]
  readonly resolvedView?: MemoryView
  readonly boundNotes: (items: readonly RecentNote[], memories: MemoryDocument) => RecentNote[]
  readonly onInTxAfterPrimary: (
    db: DatabaseSync,
    prepare: (sql: string) => StatementSync,
    forgotten: readonly MemoryRecord[],
    criteria: EpisodicTombstonePurgeCriteria,
  ) => void
}): DualDocCommitPlan<void> {
  const { document, recent, nextCommitSeqFor, ids, expected, resolvedView, boundNotes, onInTxAfterPrimary } = params
  const { affected, forgotten, nextRecentNotes } = applyForgetInDocument({
    document, recentNotes: recent.notes, ids, ...pickDefined({ expected, resolvedView }), boundNotes,
  })
  recent.notes = nextRecentNotes
  const nextCommitSeq = nextCommitSeqFor(document), txId = `tx_${randomUUID().slice(0, 12)}`
  const criteria = buildForgetEpisodicPurgeCriteria(forgotten)
  return {
    document, recent, shouldWriteRecent: true, invalidatedIds: [...affected], purgeCueRows: forgotten, changedCardIds: affected,
    nextCommitSeq, txId, result: undefined, forgottenIdsToTrack: forgotten.map(r => r.id),
    opEntry: {
      commitSeq: nextCommitSeq, txId, op: 'FORGET', scopeKey: forgotten[0] ? scopeKeyOf(forgotten[0].scope) : 'global',
      recordIds: [...affected], replacesVersionIds: [], derivedFromVersionIds: [], summary: `忘记 ${String(affected.size)} 条记忆`,
    },
    changeEvent: { kind: 'forget', affectedIds: [...affected] },
    inTxAfterPrimary: (db, prepare) => { onInTxAfterPrimary(db, prepare, forgotten, criteria) },
  }
}

/**
 * 在未巩固情景/短期记录达到阈值（默认 `>= 15`）时按作用域分桶聚合并生成可审阅合并草稿提案（墓碑与秘钥安全，绝不自动提交）。
 * @param params - 文档快照、墓碑检测回调、最小情景阈值与单次最大草稿数。
 * @returns 待暂存为 `dream-hygiene` 合并草稿的提案数组。
 */
export function collectEpisodicConsolidationProposals(params: {
  readonly document: MemoryDocument
  readonly isTombstoned: (text: string, scope: MemoryScope) => boolean
  readonly minEpisodes?: number
  readonly maxDrafts?: number
}): MemoryProposal[] {
  const { document, isTombstoned, minEpisodes = 15, maxDrafts = 2 } = params
  const eligible = document.records.filter(r =>
    r.status === 'active' && (r.category === 'shared_experience' || r.tier === 'short_term') && (r.sourceIds?.length ?? 0) <= 1)
  if (eligible.length < minEpisodes) return []
  const byScope = new Map<string, MemoryRecord[]>()
  for (const row of eligible) {
    const key = scopeKeyOf(row.scope), bucket = byScope.get(key)
    if (bucket === undefined) byScope.set(key, [row]); else bucket.push(row)
  }
  const proposals: MemoryProposal[] = []
  for (const group of byScope.values()) {
    if (proposals.length >= maxDrafts || group.length < 2) continue
    const activeIds = new Set(group.map(r => r.id))
    for (const cluster of consolidateEpisodicCluster(group)) {
      if (proposals.length >= maxDrafts || cluster.mergedCount < 2) continue
      const memberIds = cluster.memberIds.filter(id => activeIds.has(id)), text = cluster.canonicalText.trim()
      if (memberIds.length < 2 || hasEquivalentPendingMergeDraft(document.drafts, memberIds) || text.length < 4) continue
      if (isTombstoned(text, cluster.representative.scope)) continue
      try { refuseSecrets(text) } catch (error: unknown) {
        if (error instanceof TypeError || error instanceof ReferenceError) throw error
        continue
      }
      const originIds = cluster.sourceIds.length > 0 ? [...cluster.sourceIds] : memberIds
      proposals.push({
        category: cluster.representative.category, text, scope: { ...cluster.representative.scope },
        merge: memberIds, sourceIds: originIds, trustTier: 'T2_CONSOLIDATED',
        ...pickDefined({ domain: cluster.representative.domain, kind: cluster.representative.kind, topic: cluster.representative.topic }),
        source: {
          kind: 'session',
          sessionId: cluster.representative.scope.kind === 'session'
            ? cluster.representative.scope.sessionId
            : SessionId('dream-hygiene'),
          seqs: [],
          detail: '空闲情景聚类自动合并草稿',
          nature: 'observed',
        },
      })
    }
  }
  return proposals
}

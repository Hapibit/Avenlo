/** 记忆存储的纯领域规则：艾宾浩斯保持率评分、账本一致性校验与确定性演化引擎。 */
import { isDeepStrictEqual } from 'node:util'
import { isProjectMemoryText, isStudyMemoryText } from './confirmation-policy.ts'
import type { MemoryDocument } from './durable.ts'
import { audit, canonicalFact, includesPlan, isTemporaryMemory, sameFact, visible as inScope } from './evolution.ts'
import { createInitialFsrsState, classifyTransferability, extractDeterministicSlotKey, isFsrsTrackedStudyRecord, normalizeFactSlotKey, normalizeSlotKeyAlias } from './fsrs.ts'
import { pickDefined } from './internal-helpers.ts'
import { computeBodySha256, computeCardRelativePath } from './memory-cards.ts'
import { computeEffectClosureHash } from './ops-log.ts'
import type {
  MemoryDomain,
  MemoryDraft,
  MemoryId,
  MemoryKind,
  MemoryProposal,
  MemoryRecord,
  MemoryScope,
  MemorySessionSource,
  MemorySource,
  MemoryView,
} from './types.ts'
import { factDependency, memoryValidity } from './validity.ts'
import { resolveEffectiveEvolutionIntent } from './write-gate.ts'

/**
 * 判断记忆来源是否属于会话内来源（非 owner-ui / subagent-proposal）。
 * @param src - 待判定的记忆来源对象。
 * @returns 来源为会话来源时返回 true。
 */
export function isSessionSource(src: MemorySource): src is MemorySessionSource {
  return src.kind === undefined || src.kind === 'session'
}

/**
 * 判断两个来源是否指向同一会话内的同一次 observed 观测事件。
 * @param first - 第一个记忆来源。
 * @param second - 第二个记忆来源。
 * @returns 两者均为同会话 observed 来源且尾部序列号窗口一致时返回 true。
 */
export function sameObservedEvent(first: MemorySource, second: MemorySource): boolean {
  if (!isSessionSource(first) || !isSessionSource(second)) return false
  if (first.nature !== 'observed' || second.nature !== 'observed' || first.sessionId !== second.sessionId) return false
  return isDeepStrictEqual(first.seqs.slice(-3), second.seqs.slice(-3))
}

/**
 * 规范化并校验 1–64 个互不重复的记忆 ID 列表。
 * @param input - 单个记忆 ID 或只读 ID 数组。
 * @returns 至少包含一个元素的去重校验后 ID 元组。
 */
export function uniqueIds(input: MemoryId | readonly MemoryId[]): [MemoryId, ...MemoryId[]] {
  const values = typeof input === 'string' ? [input] : [...input]
  const [first, ...rest] = values
  if (first === undefined || values.length > 64 || new Set(values).size !== values.length) throw new Error('memory: expected 1–64 distinct ids')
  return [first, ...rest]
}

/**
 * 断言查找结果非空，缺失时抛出指定错误消息。
 * @param value - 查找得到的可能为空的值。
 * @param message - 缺失时抛出的错误消息。
 * @returns 收窄后的非空值。
 */
export function requireFound<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new Error(message)
  return value
}

/**
 * 推断记忆记录所属的有效领域（优先显式 domain，其次 workspace 范围与文本启发式）。
 * @param record - 包含可选领域、正文、范围与来源描述的记录摘要。
 * @returns 解析后的有效记忆领域。
 */
export function effectiveRecordDomain(record: {
  readonly domain?: MemoryDomain | undefined
  readonly text: string
  readonly scope?: MemoryScope | undefined
  readonly source: Pick<MemoryProposal['source'], 'detail'>
}): MemoryDomain {
  if (record.domain !== undefined) return record.domain
  if (record.scope?.kind === 'workspace') return 'project'
  const combined = `${record.text}\n${record.source.detail}`
  if (isStudyMemoryText(combined)) return 'study'
  if (isProjectMemoryText(combined)) return 'project'
  return 'daily'
}

/**
 * 校验偏好更新载荷是否仅包含合法的 pinned 或 importance 字段。
 * @param update - 待校验的原始更新对象。
 * @returns 结构与字段类型均合法时返回 true。
 */
export function validPreferenceUpdate(update: unknown): boolean {
  if (update === null || typeof update !== 'object') return false
  const { pinned, importance } = update as Record<string, unknown>
  return (pinned !== undefined || importance !== undefined)
    && Object.keys(update).every(key => key === 'pinned' || key === 'importance')
    && (pinned === undefined || typeof pinned === 'boolean')
}

/**
 * 检查记忆文档中是否存在已到期的 active 记录。
 * @param document - 当前记忆文档快照。
 * @param now - 当前时间戳（毫秒），默认取系统当前时间。
 * @returns 存在至少一条已到期 active 记录时返回 true。
 */
export function hasExpiredActiveRecord(document: MemoryDocument, now = Date.now()): boolean {
  return document.records.some(
    row => row.status === 'active' && row.expiresAt !== undefined && Date.parse(row.expiresAt) <= now,
  )
}

/**
 * 计算艾宾浩斯遗忘曲线的半衰期天数（临时记忆 7 天、共同经历 30 天、常规长期事实 90 天）。
 * @param record - 待评估的长期记忆记录。
 * @returns 对应的衰减半衰期天数。
 */
export function ebbinghausHalfLifeDays(record: MemoryRecord): number {
  if (record.expiresAt !== undefined || isTemporaryMemory(record.text, record.expiresAt)) {
    return 7
  }
  if (record.category === 'shared_experience') {
    return 30
  }
  return 90
}

/**
 * 判断记录是否属于豁免时钟衰减的工程、学习或行为纠偏不变量。
 * @param record - 待判定的长期记忆记录。
 * @returns 属于不变量记录时返回 true。
 */
export function isInvariantRecord(record: MemoryRecord): boolean {
  return record.kind === 'feedback'
    || record.domain === 'project'
    || record.domain === 'study'
    || record.kind === 'decision'
    || record.kind === 'convention'
    || record.kind === 'pitfall'
    || record.kind === 'mistake'
    || record.kind === 'weak_concept'
    || record.kind === 'misconception'
    || record.kind === 'reviewed_concept'
    || record.kind === 'template'
}

/**
 * 计算 0-Token 艾宾浩斯时间衰减与使用频次强化系数；置顶条目及工程/学习/行为纠偏不变量豁免时钟衰减。
 * @param record - 待评分的长期记忆记录。
 * @param pinned - 是否被用户置顶。
 * @param now - 当前时间戳（毫秒）。
 * @returns 用于上下文重排的正数保持率权重。
 */
export function computeEbbinghausScore(record: MemoryRecord, pinned: boolean, now = Date.now()): number {
  const anchorMs = Date.parse(record.lastUsedAt || record.createdAt)
  const deltaDays = Number.isFinite(anchorMs) ? Math.max(0, (now - anchorMs) / 86_400_000) : 0
  const decay = (pinned || isInvariantRecord(record)) ? 1 : Math.exp(-deltaDays / ebbinghausHalfLifeDays(record))
  const useFactor = 1 + 0.3 * Math.log1p(Math.max(0, record.useCount))
  const experienceBoost = record.category === 'shared_experience' ? 1.2 : 1
  return decay * useFactor * experienceBoost
}

/**
 * 校验文本非空且不超过指定的 UTF-8 字节上限。
 * @param text - 待校验的文本内容。
 * @param bytes - 允许的最大 UTF-8 字节数。
 * @param field - 错误消息中引用的字段名称。
 */
export function boundedText(text: string, bytes: number, field: string): void {
  if (text.trim().length === 0 || Buffer.byteLength(text) > bytes) {
    throw new Error(`memory: ${field} exceeds UTF-8 byte limit or is empty`)
  }
}

/**
 * 校验提案中的 replaces、merge 与 derivedFrom 引用均指向当前有效记录且不形成自依赖。
 * @param document - 当前记忆文档快照。
 * @param proposal - 待校验的记忆提案。
 */
export function validateReferences(document: MemoryDocument, proposal: MemoryProposal): void {
  const active = memoryValidity(document)
  if (proposal.replaces !== undefined && !active(proposal.replaces)) throw new Error('memory: replacement is no longer active')
  for (const id of proposal.derivedFrom ?? []) if (!active(id)) throw new Error('memory: derived source is no longer active')
  if (proposal.replaces !== undefined) {
    const target = requireFound(document.records.find(row => row.id === proposal.replaces), 'memory: replacement is no longer active')
    if (target.category !== proposal.category) throw new Error('memory: replacement category mismatch')
    const dependsOnOldFact = factDependency(document, target.factId)
    if ((proposal.derivedFrom ?? []).some(id => dependsOnOldFact(id))) throw new Error('memory: replacement cannot depend on the fact it would invalidate')
  }
  if (proposal.merge !== undefined) {
    if (proposal.replaces !== undefined) throw new Error('memory: invalid merge targets')
    const mergeIds = uniqueIds(proposal.merge)
    if (mergeIds.length < 2) throw new Error('memory: invalid merge targets')
    for (const id of mergeIds) {
      if (!active(id)) throw new Error('memory: merge target is no longer active')
      const target = requireFound(document.records.find(row => row.id === id), 'memory: merge target is no longer active')
      if (target.category !== proposal.category) throw new Error('memory: merge target category mismatch')
      const dependsOnOldFact = factDependency(document, target.factId)
      if ((proposal.derivedFrom ?? []).some(depId => dependsOnOldFact(depId))) {
        throw new Error('memory: merge cannot depend on a fact it would invalidate')
      }
    }
  }
}

/**
 * 收集草稿直接关联的演化影响闭包根 ID 集合（含 merge、replaces、conflictPeerIds）。
 * @param draft - 包含演化目标与冲突对端字段的草稿摘要。
 * @returns 去重后的直接目标 ID 列表。
 */
export function closureRootsOf(draft: Pick<MemoryDraft, 'replaces' | 'merge' | 'conflictPeerIds'>): MemoryId[] {
  const roots: MemoryId[] = []
  if (draft.merge !== undefined) roots.push(...draft.merge)
  if (draft.replaces !== undefined) roots.push(draft.replaces)
  if (draft.conflictPeerIds !== undefined) roots.push(...draft.conflictPeerIds)
  return [...new Set(roots)]
}

/**
 * 计算草稿在当前文档快照下的传递影响闭包哈希，用于审批提交前防篡改校验。
 * @param document - 包含当前记录列表的文档快照。
 * @param proposal - 参与哈希绑定的提案核心字段。
 * @param scope - 提案生效的可见范围。
 * @param directTargetIds - 可选的显式直接目标 ID 列表。
 * @returns 固定长度的 SHA-256 影响闭包摘要。
 */
export function computeDraftEffectClosureHash(
  document: Pick<MemoryDocument, 'records'>,
  proposal: Pick<MemoryProposal, 'category' | 'text' | 'replaces' | 'merge' | 'derivedFrom' | 'domain' | 'kind' | 'slotKey'>,
  scope: MemoryScope,
  directTargetIds?: readonly MemoryId[],
): string {
  const roots = directTargetIds !== undefined
    ? uniqueIds(directTargetIds)
    : proposal.merge !== undefined
      ? uniqueIds(proposal.merge)
      : proposal.replaces === undefined
        ? []
        : [proposal.replaces]
  const closureIds = new Set<string>()
  for (const rootId of roots) {
    const target = document.records.find(row => row.id === rootId)
    if (target === undefined) {
      closureIds.add(`missing:${rootId}`)
      continue
    }
    closureIds.add(`${target.status}:${target.id}`)
    const depends = factDependency(document, target.factId)
    for (const row of document.records) {
      if (row.status === 'active' && depends(row.id)) {
        closureIds.add(`active:${row.id}`)
      }
    }
  }
  return computeEffectClosureHash(proposal, scope, [...closureIds])
}

/**
 * 在文档内停用指定事实及其派生闭包；提供 replacement 时将原事实标为 superseded，否则标为 deleted/invalidated。
 * @param document - 将被原地更新的记忆文档。
 * @param id - 待停用的目标记录 ID。
 * @param replacement - 可选的新版本替换记录 ID。
 * @param intent - 可选演化意图：`change` 标为 `superseded`，`correct` 标为 `invalidated`。
 */
export function invalidate(
  document: MemoryDocument,
  id: MemoryId,
  replacement?: MemoryId,
  intent: 'change' | 'correct' = 'change',
): void {
  const target = document.records.find(row => row.id === id)
  if (target === undefined) throw new Error('memory: unknown fact')
  const affected = factDependency(document, target.factId)
  for (const row of document.records) {
    if (!affected(row.id)) continue
    if (replacement !== undefined && row.factId === target.factId) {
      if (row.status === 'active') {
        if (intent === 'correct') {
          row.status = 'invalidated'
          row.invalidatedBy = replacement
        } else {
          row.status = 'superseded'
          row.supersededBy = replacement
        }
      }
    } else {
      row.status = row.factId === target.factId ? 'deleted' : 'invalidated'
      row.invalidatedBy = replacement ?? id
    }
  }
}

/**
 * 检查 ID 列表中的重复项，并将可读告警追加到 issues 数组中。
 * @param ids - 待检查的 ID 序列。
 * @param label - 告警文本中使用的实体类别标签。
 * @param issues - 收集问题的可变输出数组。
 */
function duplicateIdIssues(ids: readonly string[], label: string, issues: string[]): void {
  const counts = new Map<string, number>()
  for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
  for (const [id, count] of counts) if (count > 1) issues.push(`${label} ID 重复：${id}（${count} 次）`)
}

/**
 * 只读核对账本记录、草稿与演化历史之间的引用和状态一致性；不修复或重排文档。
 * @param document - 待审计的记忆文档快照。
 * @returns 发现的所有账本一致性问题描述列表；健康时为空数组。
 */
export function ledgerIssues(document: MemoryDocument): string[] {
  const issues: string[] = []
  duplicateIdIssues(document.records.map(row => row.id), '记录', issues)
  duplicateIdIssues(document.drafts.map(row => row.id), '草稿', issues)
  duplicateIdIssues(document.evolutions.map(row => row.id), '演化', issues)
  const records = new Set(document.records.map(row => row.id))
  const evolutions = new Set(document.evolutions.map(row => row.id))
  for (const evolution of document.evolutions) {
    for (const id of evolution.oldIds) if (!records.has(id)) issues.push(`演化 ${evolution.id} 的 oldIds 引用了不存在的记录：${id}`)
    for (const id of evolution.newIds) if (!records.has(id)) issues.push(`演化 ${evolution.id} 的 newIds 引用了不存在的记录：${id}`)
    for (const guard of evolution.guards) if (!records.has(guard.id)) issues.push(`演化 ${evolution.id} 的 guards 引用了不存在的记录：${guard.id}`)
    if (evolution.undoOf !== undefined && !evolutions.has(evolution.undoOf)) issues.push(`演化 ${evolution.id} 的 undoOf 指向不存在的演化：${evolution.undoOf}`)
  }
  for (const row of document.records) {
    if (row.status !== 'active') continue
    if (row.supersededBy !== undefined) issues.push(`active 记录 ${row.id} 带有 supersededBy 标记：${row.supersededBy}`)
    if (row.invalidatedBy !== undefined) issues.push(`active 记录 ${row.id} 带有 invalidatedBy 标记：${row.invalidatedBy}`)
  }
  return issues
}

function sameMemoryScope(a: MemoryScope, b: MemoryScope): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  if (a.kind === 'global') return true
  if (a.kind === 'workspace' && b.kind === 'workspace') return a.workspaceId === b.workspaceId
  if (a.kind === 'session' && b.kind === 'session') return a.sessionId === b.sessionId
  return false
}

/**
 * 解析供演化与冲突比对使用的规范中英双语槽位键：
 * 优先对显式或工程确定性槽位执行别名归一化，未命中时回退至双语 `normalizeFactSlotKey`。
 * @param record - 包含正文及可选领域、种类、槽位键、范围与来源描述的记录片段。
 * @returns 归一化后的可比对槽位键；无确定性槽位时返回 `undefined`。
 */
export function resolveComparableSlotKey(record: {
  readonly text: string
  readonly domain?: MemoryDomain | undefined
  readonly kind?: MemoryKind | undefined
  readonly slotKey?: string | undefined
  readonly scope?: MemoryScope | undefined
  readonly source: Pick<MemoryProposal['source'], 'detail'>
}): string | undefined {
  const domain = effectiveRecordDomain(record)
  const rawExplicit = record.slotKey !== undefined && normalizeSlotKeyAlias(record.slotKey) === 'user::allergy'
    ? undefined
    : record.slotKey
  const deterministic = rawExplicit ?? extractDeterministicSlotKey(record.text, domain, record.kind)
  if (deterministic !== undefined) return normalizeSlotKeyAlias(deterministic)
  return normalizeFactSlotKey(record.text, {
    domain,
    ...pickDefined({ kind: record.kind }),
  })
}

/**
 * 先解析完整演化目标（单目标 replaces 或多目标 merge），再决定立即提交或落草稿。
 * @param document - 当前记忆文档快照。
 * @param input - 原始记忆提案。
 * @param scope - 已裁定的目标可见范围。
 * @param view - 可选的当前会话/工作区视图。
 * @param owner - 是否以 owner 权限跳过视图可见性过滤。
 * @returns 解析好 scope、slotKey 及 replaces/merge 目标的提案副本。
 */
export function resolveEvolution(
  document: MemoryDocument, input: MemoryProposal, scope: MemoryScope, view?: MemoryView, owner = false,
): MemoryProposal {
  if (input.replaces !== undefined || input.merge !== undefined) return { ...input, scope }
  const active = memoryValidity(document)
  const inputDomain = effectiveRecordDomain({ domain: input.domain, text: input.text, scope, source: input.source })
  const rawInputSlot = input.slotKey !== undefined && normalizeSlotKeyAlias(input.slotKey) === 'user::allergy'
    ? undefined
    : input.slotKey
  const persistedSlot = rawInputSlot ?? extractDeterministicSlotKey(input.text, inputDomain, input.kind)
  const comparableSlot = persistedSlot !== undefined
    ? normalizeSlotKeyAlias(persistedSlot)
    : normalizeFactSlotKey(input.text, { domain: inputDomain, ...pickDefined({ kind: input.kind }) })
  const inputHasFact = sameFact(input.text, { text: input.text })
  const targets = document.records.filter(row => active(row.id) && row.category === input.category && (owner || inScope(row.scope, view))
    && sameMemoryScope(row.scope, scope) && row.expiresAt === input.expiresAt
    && (
      (inputHasFact && sameFact(input.text, row))
      || includesPlan(input.text, row)
      || (
        comparableSlot !== undefined
        && resolveComparableSlotKey(row) === comparableSlot
      )
    )).map(row => row.id)
  return {
    ...input,
    scope,
    ...pickDefined({
      slotKey: persistedSlot ?? comparableSlot,
      merge: targets.length > 1 ? targets : undefined,
      replaces: targets.length <= 1 ? targets[0] : undefined,
    }),
  }
}

interface PrecomputedConflictInput {
  readonly category: MemoryProposal['category']
  readonly text: string
  readonly canonical: string
  readonly comparableSlot: string | undefined
  readonly hasFact: boolean
  readonly source: MemoryProposal['source']
}

function precomputeConflictInput(
  input: Pick<MemoryProposal, 'text' | 'category' | 'source' | 'slotKey' | 'domain' | 'kind'>,
  scope: MemoryScope,
): PrecomputedConflictInput {
  const comparableSlot = resolveComparableSlotKey({
    text: input.text,
    domain: input.domain,
    kind: input.kind,
    slotKey: input.slotKey,
    scope,
    source: input.source,
  })
  return {
    category: input.category,
    text: input.text,
    canonical: canonicalFact(input.text),
    comparableSlot,
    hasFact: sameFact(input.text, { text: input.text }),
    source: input.source,
  }
}

function conflictsWithPrecomputed(
  record: MemoryRecord,
  pre: PrecomputedConflictInput,
  scope: MemoryScope,
  view?: MemoryView,
  overlap?: (first: MemoryScope, second: MemoryScope) => boolean,
): boolean {
  if (record.category !== pre.category) return false
  const slotMatch = pre.comparableSlot !== undefined
    && resolveComparableSlotKey(record) === pre.comparableSlot
  if (!(
    slotMatch
    || canonicalFact(record.text) === pre.canonical
    || (pre.hasFact && sameFact(pre.text, record))
    || includesPlan(pre.text, record)
  )) return false
  if (isSessionSource(record.source) && record.source.nature === 'observed'
    && isSessionSource(pre.source) && pre.source.nature === 'observed'
    && !sameObservedEvent(record.source, pre.source)) return false
  return sameMemoryScope(record.scope, scope)
    || record.scope.kind === 'global' || scope.kind === 'global'
    || (view !== undefined && inScope(record.scope, view) && inScope(scope, view))
    || (record.scope.kind !== scope.kind && overlap !== undefined && overlap(record.scope, scope))
}

/** 判断一条现有记录与待写入提案在语义/槽位及可见范围上是否存在冲突。 */
export function conflictsWith(
  record: MemoryRecord, input: Pick<MemoryProposal, 'text' | 'category' | 'source' | 'slotKey' | 'domain' | 'kind'>, scope: MemoryScope,
  view?: MemoryView, overlap?: (first: MemoryScope, second: MemoryScope) => boolean,
): boolean {
  if (record.category !== input.category) return false
  return conflictsWithPrecomputed(record, precomputeConflictInput(input, scope), scope, view, overlap)
}

/** 执行确定性演化提交：重验范围、目标有效性与冲突后，停用旧版本、写入新记录并追加审计日志。 */
export function applyEvolution(
  document: MemoryDocument, draft: MemoryDraft, approvedBy: string, view?: MemoryView, owner = false,
  overlap?: (first: MemoryScope, second: MemoryScope) => boolean,
  allowCoexistIds?: ReadonlySet<MemoryId>,
): MemoryRecord {
  validateReferences(document, draft)
  const scope = draft.scope ?? { kind: 'global' }
  if (!owner && !inScope(scope, view)) throw new Error('memory: 提交时草稿不再属于当前可见范围。')
  const targets = draft.merge === undefined ? draft.replaces === undefined ? [] : [draft.replaces] : uniqueIds(draft.merge)
  if (draft.merge !== undefined && (targets.length < 2 || draft.replaces !== undefined)) throw new Error('memory: invalid merge targets')
  const active = memoryValidity(document)
  const dependencies = [...targets, ...draft.derivedFrom ?? []]
  if (dependencies.some((id) => {
    const row = document.records.find(row => row.id === id)
    return row === undefined || !active(id) || (!owner && !inScope(row.scope, view))
  })) throw new Error('memory: 演化目标已失效或当前不可见。')
  for (const parentId of draft.derivedFrom ?? []) {
    const parent = document.records.find(row => row.id === parentId)
    if (parent !== undefined && scope.kind === 'workspace' && parent.scope.kind === 'session') {
      throw new Error('memory: session 派生不能扩散到 workspace。')
    }
  }
  const roots = targets.map(id => requireFound(document.records.find(row => row.id === id), 'memory: 演化目标已失效或当前不可见。').factId)
  if ((draft.derivedFrom ?? []).some(id => roots.some(root => factDependency(document, root)(id)))) throw new Error('memory: replacement cannot depend on a merged fact')
  const affected = roots.map(root => factDependency(document, root))
  const before = structuredClone(document.records.filter(row => active(row.id) && affected.some(depends => depends(row.id))))
  const invalidated = new Set(before.map(row => row.id))
  const preConflict = precomputeConflictInput(draft, scope)
  const conflictingRows = document.records.filter(
    row => active(row.id)
      && !invalidated.has(row.id)
      && !allowCoexistIds?.has(row.id)
      && conflictsWithPrecomputed(row, preConflict, scope, view, overlap),
  )
  if (conflictingRows.length > 0) {
    const visibleConflicts = conflictingRows
      .filter(row => owner || inScope(row.scope, view))
      .slice(0, 5)
      .map(row => ({
        id: row.id,
        scope: row.scope.kind,
        text: row.text.slice(0, 120),
      }))
    const detail = visibleConflicts.length > 0
      ? ` conflicts=${JSON.stringify(visibleConflicts)} 下一步建议：若用户持久改变该事实，请调用 avenlo_memory_correct 并传入 replaces 对应 id；若仅本轮临时状态，请勿覆盖长期记忆。`
      : ''
    throw new Error(`memory: 当前现状或本批结果存在冲突，请重新选择或创建草稿。${detail}`)
  }
  const nowIso = new Date(Date.now()).toISOString()
  const evolutionIntent = resolveEffectiveEvolutionIntent(draft)
  for (const target of targets) {
    invalidate(document, target, draft.id, evolutionIntent)
    const oldRow = document.records.find(row => row.id === target)
    if (oldRow !== undefined) {
      if (oldRow.validTo === undefined) oldRow.validTo = nowIso
      if (evolutionIntent === 'change' && oldRow.supersededAt === undefined) oldRow.supersededAt = nowIso
      if (oldRow.occurredTo === undefined) oldRow.occurredTo = nowIso
    }
  }
  const draftDomain = effectiveRecordDomain({ domain: draft.domain, text: draft.text, scope, source: draft.source })
  const rawDraftSlot = draft.slotKey !== undefined && normalizeSlotKeyAlias(draft.slotKey) === 'user::allergy'
    ? undefined
    : draft.slotKey
  const slotKey = rawDraftSlot
    ?? extractDeterministicSlotKey(draft.text, draftDomain, draft.kind)
    ?? normalizeFactSlotKey(draft.text, { domain: draftDomain, ...pickDefined({ kind: draft.kind }) })
  const transferability = draft.transferability ?? classifyTransferability({ text: draft.text, ...pickDefined({ kind: draft.kind }) })
  const needsInitialFsrs = draft.fsrs === undefined && isFsrsTrackedStudyRecord(pickDefined({
    domain: draft.domain,
    kind: draft.kind,
    mastery: draft.mastery,
  }))
  const record: MemoryRecord = {
    ...structuredClone(draft),
    scope,
    lastUsedAt: nowIso,
    useCount: 0,
    factId: roots[0] ?? draft.id,
    status: 'active',
    approvedBy,
    validFrom: draft.createdAt || nowIso,
    bodySha256: computeBodySha256(draft.text),
    transferability,
    ...pickDefined({
      slotKey,
      fsrs: needsInitialFsrs ? createInitialFsrsState(nowIso, draft.mastery === 'weak') : undefined,
      replaces: targets[0],
      historyFrom: targets[0] === undefined ? undefined : targets,
    }),
  }
  record.bodyRef = computeCardRelativePath(record)
  document.records.push(record)
  if (before.length > 0) audit(document, targets.length > 1 ? 'merge' : 'replace', before, [record], `${targets.length > 1 ? '合并' : '更正'}为：${record.text}`)
  return record
}

/** 会话临时记忆策略、工作区代码锚点活性/槽位缓存、变更订阅中心与写校验辅助。 */

import { SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { assertSafeWorkspaceMetadataPaths, MemoryCodeLivenessChecker } from './code-grounding.ts'
import { voiceOriginSessionId } from './cues.ts'
import { parseProceduralSkillSpec, type MemoryDocument, type RecentDocument } from './durable.ts'
import { needsSensitiveConfirmation, refuseSecrets } from './evolution.ts'
import { evictMapHead, pickDefined } from './internal-helpers.ts'
import type { MemoryCardEditDiff, WorkspaceAnchorIdentity } from './memory-cards.ts'
import {
  extractSlotsFromTextReadonly,
  formatActiveSlotProfileKey,
  resolveActiveSlotProfile,
  WorkspaceManifestCache,
  type ActiveSlotProfile,
  type CanonicalTechSlot,
} from './slot-firewall.ts'
import { boundedText } from './store-evolution.ts'
import {
  loadPersistedSessionLenses, persistSessionLensSafely, resolveSessionPolicy, type SessionLensPersistence,
} from './session-lens-persistence.ts'
import type {
  MemoryDomain,
  MemoryDraft,
  MemoryId,
  MemoryKind,
  MemoryMastery,
  MemoryProposal,
  MemoryRecord,
  MemoryScope,
  MemoryView,
  RecentNote,
  SessionMemoryLens,
  SessionMemoryPolicy,
} from './types.ts'
import type { ExpectedRecordRevCheck, WriteGateSnapshot } from './write-gate.ts'

/** 产品近期上限；配置只能下调，包含输出包装和元数据。 */
export const RECENT_HARD_BYTES = 4096
/** 近期投影完整结果的产品条数硬顶。 */
export const RECENT_HARD_ITEMS = 8

const MAX_SESSION_POLICIES = 512
const MAX_MUTED_RECORDS_PER_SESSION = 128

/**
 * 构造空的长期记忆真源文档结构。
 * @returns 初始化为 format 2 的空记忆文档。
 */
export function emptyMemories(): MemoryDocument {
  return { format: 2, drafts: [], records: [], approvals: [], evolutions: [], cautious: false }
}

/**
 * 构造空的近期要点文档结构。
 * @returns 初始化为 format 1 的空近期文档。
 */
export function emptyRecent(): RecentDocument {
  return { format: 1, notes: [] }
}

/**
 * 校验并脱敏检测可选的 MemRL 程序性技能结构。
 * @param skill - 待检验的程序性技能载荷。
 */
function validateProposalProceduralSkill(skill: MemoryProposal['proceduralSkill']): void {
  if (skill === undefined) return
  const parsed = parseProceduralSkillSpec(skill)
  refuseSecrets(parsed.goal)
  if (parsed.applicability !== undefined) refuseSecrets(parsed.applicability)
  for (const step of parsed.steps) refuseSecrets(step)
  for (const cue of parsed.pitfallCues ?? []) refuseSecrets(cue)
}

function validateBoundedSecretStringList(
  list: readonly string[] | undefined,
  maxItems: number,
  maxItemBytes: number,
  label: string,
): void {
  if (list === undefined) return
  if (list.length > maxItems) throw new Error(`memory: ${label} exceeds ${String(maxItems)} items`)
  for (const item of list) {
    boundedText(item, maxItemBytes, label)
    refuseSecrets(item)
  }
}

/**
 * 校验长期记忆可选元数据字段的凭据拒绝与 `durable.ts` 落盘字节/条数硬界，防止写入可破坏 `memories.json` 的值。
 * @param fields - 待校验的可选元数据字段集合。
 */
export function validateProposalMetadataFields(fields: {
  readonly topic?: string
  readonly tags?: readonly string[]
  readonly globs?: readonly string[]
  readonly anchoredPaths?: readonly string[]
  readonly artifactRef?: string
  readonly facets?: readonly string[]
}): void {
  if (fields.topic !== undefined) {
    boundedText(fields.topic, 128, 'topic')
    refuseSecrets(fields.topic)
  }
  if (fields.artifactRef !== undefined) {
    boundedText(fields.artifactRef, 512, 'artifactRef')
    refuseSecrets(fields.artifactRef)
  }
  validateBoundedSecretStringList(fields.tags, 16, 64, 'tags')
  validateBoundedSecretStringList(fields.globs, 16, 128, 'globs')
  validateBoundedSecretStringList(fields.anchoredPaths, 16, 256, 'anchoredPaths')
  validateBoundedSecretStringList(fields.facets, 12, 64, 'facets')
}

/**
 * 将客户端提交的本地卡片编辑差异与服务端实时扫描结果逐条核验，阻断伪造差异与被阻断项提交。
 * @param requested - 客户端提交的待确认差异列表。
 * @param scanned - 服务端刚重新扫描磁盘得到的真实差异列表。
 * @returns 通过服务端核验的可执行差异列表。
 */
export function verifyLocalCardEditDiffs(
  requested: readonly MemoryCardEditDiff[],
  scanned: readonly MemoryCardEditDiff[],
): MemoryCardEditDiff[] {
  const byId = new Map(scanned.map(item => [item.id, item] as const))
  const verified: MemoryCardEditDiff[] = []
  for (const diff of requested) {
    const actual = byId.get(diff.id)
    if (actual === undefined || actual.blockedReason !== undefined || actual.kind !== diff.kind) continue
    if (actual.kind === 'modified' && diff.newText !== actual.newText) continue
    verified.push(actual)
  }
  return verified
}

/**
 * 对长期记忆提案或写入请求执行统一的密钥拒绝、UTF-8 长度限制、程序性技能检查及工作区路径安全校验。
 * @param params - 待校验输入、已核验原话及可选工作区物理根目录。
 */
export function validateProposalWriteInputs(params: {
  readonly input: MemoryProposal
  readonly verifiedSourceText?: string
  readonly workspaceRoot?: string
  readonly requireSensitiveConfirmation?: boolean
  readonly confirmed?: boolean
  readonly deferSensitiveConfirmation?: boolean
}): void {
  const {
    input,
    verifiedSourceText,
    workspaceRoot,
    requireSensitiveConfirmation = false,
    confirmed = false,
    deferSensitiveConfirmation = false,
  } = params
  if (input.source.kind === 'owner-ui' && (typeof input.source.operationId !== 'string' || input.source.operationId.trim().length === 0)) {
    throw new Error('memory: owner-ui source requires a non-empty operationId')
  }
  refuseSecrets(verifiedSourceText ?? input.text)
  refuseSecrets(input.text)
  refuseSecrets(input.source.detail)
  boundedText(input.text, 4096, 'memory text')
  boundedText(input.source.detail, 1024, 'source detail')
  validateProposalMetadataFields(pickDefined({
    topic: input.topic,
    tags: input.tags,
    globs: input.globs,
    anchoredPaths: input.anchoredPaths,
    artifactRef: input.artifactRef,
    facets: input.facets,
  }))
  validateProposalProceduralSkill(input.proceduralSkill)
  assertSafeWorkspaceMetadataPaths(
    pickDefined({
      globs: input.globs,
      artifactRef: input.artifactRef,
      anchoredPaths: input.anchoredPaths,
    }),
    workspaceRoot,
  )
  if (
    requireSensitiveConfirmation
    && needsSensitiveConfirmation(input.text, input.source.detail)
    && !confirmed
    && !deferSensitiveConfirmation
  ) {
    throw new Error('memory: 敏感内容必须先取得用户确认。')
  }
}

/**
 * 判断单条近期要点在指定会话视图下是否可见。
 * @param note - 待判定的近期要点记录。
 * @param view - 当前解析后的会话与工作区视角。
 * @returns 本会话创建或同工作区/全局已共享时返回 `true`。
 */
export function isRecentNoteVisibleInView(note: RecentNote, view: MemoryView): boolean {
  if (note.source.sessionId === view.sessionId) return true
  if (note.sharing !== 'shared') return false
  if (note.workspaceId !== undefined && note.workspaceId !== view.workspaceId) return false
  return true
}

/**
 * 通过 Host 提供的解析器解析正式成员视图，并保留调用方显式附加的会话临时策略。
 * @param view - 原始视图对象。
 * @param resolveView - 可选 Host 会话视图解析器。
 * @returns 合并临时滤镜与忽略列表后的权威视图。
 */
export function resolveScopedView(
  view: MemoryView,
  resolveView?: (sessionId: SessionId) => MemoryView,
): MemoryView {
  const base = resolveView?.(view.sessionId) ?? view
  if (view.lens === undefined && view.mutedIds === undefined) return base
  return {
    ...base,
    ...pickDefined({ lens: view.lens, mutedIds: view.mutedIds }),
  }
}

/** 管理每会话记忆透镜（持久化到核心库）与临时忽略列表（有界 LRU，仅驻留内存）。 */
export class SessionPolicyRegistry {
  private readonly sessionPolicies = new Map<SessionId, { lens: SessionMemoryLens; mutedIds: Set<MemoryId> }>()
  private readonly persistedLenses: Map<SessionId, SessionMemoryLens>
  private policyEpoch = 0

  constructor(
    private readonly onPolicyChange?: () => void,
    private readonly lensPersistence?: SessionLensPersistence,
  ) {
    this.persistedLenses = lensPersistence === undefined
      ? new Map<SessionId, SessionMemoryLens>()
      : loadPersistedSessionLenses(lensPersistence.coreDb)
  }

  /** 读取纯内存会话策略变更累计代次（每次切换滤镜或忽略均单调递增）。 */
  get currentPolicyEpoch(): number {
    return this.policyEpoch
  }

  private bumpEpoch(): void {
    this.policyEpoch += 1
    this.onPolicyChange?.()
  }

  private evictOldestIfNeeded(): void {
    evictMapHead(this.sessionPolicies, MAX_SESSION_POLICIES)
  }

  private recordLens(sessionId: SessionId, lens: SessionMemoryLens): void {
    if (lens === 'full') this.persistedLenses.delete(sessionId)
    else this.persistedLenses.set(sessionId, lens)
    const persistence = this.lensPersistence
    if (persistence !== undefined) persistSessionLensSafely(persistence.coreDb, sessionId, lens, persistence.onError)
  }

  /**
   * 读取指定会话当前的纯内存临时记忆策略。
   * @param sessionId - 会话标识。
   * @returns 滤镜模式与已忽略记忆 ID 列表副本。
   */
  getPolicy(sessionId: SessionId): SessionMemoryPolicy {
    const entry = this.sessionPolicies.get(sessionId)
    const policy: SessionMemoryPolicy = entry === undefined
      ? { lens: 'full', mutedIds: [] }
      : { lens: entry.lens, mutedIds: [...entry.mutedIds] }
    return resolveSessionPolicy(policy, this.persistedLenses.get(sessionId))
  }

  /**
   * 检查指定会话（含语音隔离桶来源根会话）是否处于无痕记忆模式。
   * @param sessionId - 会话标识或语音线索桶会话标识。
   * @returns 当前或持久化记忆透镜为 `incognito` 时返回 `true`。
   */
  isIncognito(sessionId: SessionId | string): boolean {
    const sid = SessionId(String(sessionId))
    if (this.getPolicy(sid).lens === 'incognito') return true
    const origin = voiceOriginSessionId(String(sessionId))
    return origin !== undefined && this.getPolicy(origin).lens === 'incognito'
  }

  /**
   * 切换指定会话的临时记忆滤镜模式（`'full' | 'workspace' | 'incognito'`）。
   * @param sessionId - 会话标识。
   * @param lens - 目标滤镜模式。
   * @returns 更新后的会话策略副本。
   */
  setLens(sessionId: SessionId, lens: SessionMemoryLens): SessionMemoryPolicy {
    const rawLens: string = lens
    if (rawLens !== 'full' && rawLens !== 'workspace' && rawLens !== 'incognito') {
      throw new Error('memory: invalid session memory lens')
    }
    const existing = this.sessionPolicies.get(sessionId)
    if (lens === 'full' && (existing === undefined || existing.mutedIds.size === 0)) {
      this.sessionPolicies.delete(sessionId)
      this.recordLens(sessionId, lens)
      this.bumpEpoch()
      return { lens: 'full', mutedIds: [] }
    }
    const next = existing ?? { lens: 'full', mutedIds: new Set<MemoryId>() }
    next.lens = lens
    this.sessionPolicies.delete(sessionId)
    this.sessionPolicies.set(sessionId, next)
    this.evictOldestIfNeeded()
    this.recordLens(sessionId, lens)
    this.bumpEpoch()
    return { lens: next.lens, mutedIds: [...next.mutedIds] }
  }

  /**
   * 在当前会话临时忽略指定记忆条目。
   * @param sessionId - 会话标识。
   * @param id - 待忽略的记忆条目 ID。
   * @returns 更新后的会话策略副本。
   */
  muteRecord(sessionId: SessionId, id: MemoryId): SessionMemoryPolicy {
    const existing = this.sessionPolicies.get(sessionId) ?? { lens: 'full' as SessionMemoryLens, mutedIds: new Set<MemoryId>() }
    if (existing.mutedIds.size >= MAX_MUTED_RECORDS_PER_SESSION && !existing.mutedIds.has(id)) {
      const oldest = existing.mutedIds.values().next()
      if (!oldest.done) existing.mutedIds.delete(oldest.value)
    }
    existing.mutedIds.add(id)
    this.sessionPolicies.delete(sessionId)
    this.sessionPolicies.set(sessionId, existing)
    this.evictOldestIfNeeded()
    this.bumpEpoch()
    return resolveSessionPolicy({ lens: existing.lens, mutedIds: [...existing.mutedIds] }, this.persistedLenses.get(sessionId))
  }

  /**
   * 恢复当前会话中被临时忽略的记忆条目。
   * @param sessionId - 会话标识。
   * @param id - 待恢复的记忆条目 ID。
   * @returns 更新后的会话策略副本。
   */
  unmuteRecord(sessionId: SessionId, id: MemoryId): SessionMemoryPolicy {
    const existing = this.sessionPolicies.get(sessionId)
    if (existing === undefined) return resolveSessionPolicy({ lens: 'full', mutedIds: [] }, this.persistedLenses.get(sessionId))
    const removed = existing.mutedIds.delete(id)
    if (existing.lens === 'full' && existing.mutedIds.size === 0) {
      this.sessionPolicies.delete(sessionId)
      if (removed) this.bumpEpoch()
      return resolveSessionPolicy({ lens: 'full', mutedIds: [] }, this.persistedLenses.get(sessionId))
    }
    if (removed) this.bumpEpoch()
    return resolveSessionPolicy({ lens: existing.lens, mutedIds: [...existing.mutedIds] }, this.persistedLenses.get(sessionId))
  }

  /**
   * 清理指定会话的内存临时记忆策略。
   * @param sessionId - 已销毁或重置的会话标识。
   */
  clear(sessionId: SessionId, options?: { readonly keepPersistedLens?: boolean }): void {
    this.sessionPolicies.delete(sessionId)
    if (options?.keepPersistedLens !== true) this.recordLens(sessionId, 'full')
  }

  /**
   * 将当前会话临时策略合并至视图对象；无自定义策略时原样返回以保持零额外分配。
   * @param view - 基础视图对象。
   * @returns 附加临时滤镜与忽略集的视图对象。
   */
  applyToView(view: MemoryView): MemoryView {
    const entry = this.sessionPolicies.get(view.sessionId)
    const persistedLens = this.persistedLenses.get(view.sessionId)
    const entryLens = entry !== undefined && entry.lens !== 'full' ? entry.lens : undefined
    const lens = entryLens ?? (persistedLens !== undefined && persistedLens !== 'full' ? persistedLens : undefined)
    const mutedIds = entry !== undefined && entry.mutedIds.size > 0 ? new Set(entry.mutedIds) : undefined
    if (lens === undefined && mutedIds === undefined) return view
    return { ...view, ...pickDefined({ lens, mutedIds }) }
  }
}

/** 维护工作区多锚定身份、物理根目录映射、R1 代码锚点活性缓存与 R2 技术栈语言槽解析。 */
export class WorkspaceLivenessCoordinator {
  /** 已解析登记的工作区多锚定身份映射表。 */
  readonly workspaceAnchors = new Map<string, WorkspaceAnchorIdentity>()
  private readonly workspaceRoots = new Map<string, string>()
  private workspaceRootResolver?: (workspaceId: WorkspaceId) => string | undefined
  private readonly livenessChecker = new MemoryCodeLivenessChecker()
  /** 工作区技术栈清单缓存。 */
  readonly manifestCache = new WorkspaceManifestCache()
  private livenessVersion = 0
  private readonly recordSlotMemo = new WeakMap<MemoryRecord, {
    readonly text: string
    readonly topic: string | undefined
    readonly tags: readonly string[] | undefined
    readonly slotKey: string | undefined
    readonly slots: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>
  }>()
  private readonly viewPartitionMemo = new WeakMap<readonly MemoryRecord[], {
    readonly anchoredWorkspaceRecords: readonly MemoryRecord[]
    readonly workspaceRecords: readonly MemoryRecord[]
  }>()
  private cachedWsP2State: {
    readonly approvedRef: readonly MemoryRecord[]
    readonly wsRoot: string | undefined
    readonly livenessVersion: number
    readonly driftedKey: string
    readonly wsAggregated: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>
  } | undefined = undefined

  private getRecordSlots(record: MemoryRecord): ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>> {
    const cached = this.recordSlotMemo.get(record)
    if (
      cached !== undefined
      && cached.text === record.text
      && cached.topic === record.topic
      && cached.tags === record.tags
      && cached.slotKey === record.slotKey
    ) {
      return cached.slots
    }
    const slots = extractSlotsFromTextReadonly(record.text, {
      mode: 'record',
      ...pickDefined({ topic: record.topic, tags: record.tags, slotKey: record.slotKey }),
    })
    this.recordSlotMemo.set(record, {
      text: record.text,
      topic: record.topic,
      tags: record.tags,
      slotKey: record.slotKey,
      slots,
    })
    return slots
  }

  /**
   * 登记工作区多锚定身份以支持明文卡片按稳定目录归档。
   * @param workspaceId - 工作区标识。
   * @param identity - 解析后的目录别名与主锚点摘要。
   */
  registerAnchor(workspaceId: string, identity: WorkspaceAnchorIdentity): void {
    this.workspaceAnchors.set(workspaceId, identity)
  }

  /**
   * 登记工作区物理根目录路径并在路径变化时递增活性版本号。
   * @param workspaceId - 官方工作区标识。
   * @param rootPath - 物理根目录绝对路径。
   */
  registerRoot(workspaceId: WorkspaceId | string, rootPath: string): void {
    const trimmed = rootPath.trim()
    if (trimmed.length === 0) return
    const key = String(workspaceId)
    const prev = this.workspaceRoots.get(key)
    this.workspaceRoots.set(key, trimmed)
    if (prev !== trimmed) {
      this.livenessVersion += 1
      this.cachedWsP2State = undefined
    }
  }

  /**
   * 设置可选的延迟工作区物理根目录回退解析器。
   * @param fn - 按工作区标识查询根目录路径的回调函数。
   */
  setRootResolver(fn: (workspaceId: WorkspaceId) => string | undefined): void {
    this.workspaceRootResolver = fn
  }

  /**
   * 解析工作区当前的物理根目录；未命中缓存时尝试调用延迟解析器并回填。
   * @param workspaceId - 可选工作区标识。
   * @returns 工作区根目录绝对路径或 `undefined`。
   */
  resolveRoot(workspaceId?: WorkspaceId): string | undefined {
    if (workspaceId === undefined) return undefined
    const direct = this.workspaceRoots.get(String(workspaceId))
    if (direct !== undefined) return direct
    const resolved = this.workspaceRootResolver?.(workspaceId)
    if (resolved !== undefined && resolved.trim().length > 0) {
      this.workspaceRoots.set(String(workspaceId), resolved)
      return resolved
    }
    return undefined
  }

  /**
   * 主动失效指定或全部工作区的代码活性检测与清单缓存。
   * @param workspaceRoot - 可选工作区根目录；省略时清空全部缓存。
   */
  invalidateCache(workspaceRoot?: string): void {
    this.livenessChecker.invalidate(workspaceRoot)
    this.manifestCache.invalidate(workspaceRoot)
    this.livenessVersion += 1
    this.cachedWsP2State = undefined
  }

  /**
   * 检测单条工作区记忆所锚定的物理代码路径是否已全部失效（漂移）。
   * @param record - 待检测的记忆条目。
   * @param dirMtimeMemo - 可选同轮共享目录 `mtimeMs` 缓存。
   * @returns 当条目的全部具体代码锚点均失效时返回 `true`。
   */
  isRecordCodeDrifted(record: MemoryRecord, dirMtimeMemo?: Map<string, number>): boolean {
    if (record.scope.kind !== 'workspace') return false
    const wsRoot = this.resolveRoot(record.scope.workspaceId)
    if (wsRoot === undefined) return false
    return this.livenessChecker.checkRecord(record, wsRoot, Date.now(), dirMtimeMemo).state === 'drifted'
  }

  /**
   * 返回代码活性检查器针对单条记录的缺失路径列表（若未漂移则返回 `undefined`）。
   * @param record - 待检查记忆条目。
   * @param nowMs - 基准时间戳（毫秒）。
   * @param dirMtimeMemo - 可选目录修改时间缓存。
   * @returns 漂移时的缺失路径列表，否则 `undefined`。
   */
  findCodeDriftedPaths(
    record: MemoryRecord,
    nowMs: number,
    dirMtimeMemo?: Map<string, number>,
  ): readonly string[] | undefined {
    if (record.scope.kind !== 'workspace') return undefined
    const wsRoot = this.resolveRoot(record.scope.workspaceId)
    if (wsRoot === undefined) return undefined
    const status = this.livenessChecker.checkRecord(record, wsRoot, nowMs, dirMtimeMemo)
    return status.state === 'drifted' ? status.missingPaths : undefined
  }

  /**
   * 为给定作用域计算明文卡片目录标签（`<folderSlug>--<anchor8>`）。
   * @param scope - 记忆作用域。
   * @returns 工作区目录标签，非工作区或未锚定时返回 `undefined`。
   */
  anchorLabelForScope(scope: MemoryScope): string | undefined {
    if (scope.kind !== 'workspace') return undefined
    const identity = this.workspaceAnchors.get(scope.workspaceId)
    return identity === undefined ? undefined : `${identity.folderSlug}--${identity.primaryAnchor.slice(0, 8)}`
  }

  /**
   * 批量计算当前视图下的代码漂移判定闭包、活跃语言槽防火墙画像及对应稳定缓存键。
   * @param params - 解析视图、有效条目与可选查询文本。
   * @returns 漂移判定器、活跃语言槽画像及稳定性缓存键集合。
   */
  computeViewSlotAndDriftState(params: {
    readonly resolvedView: MemoryView
    readonly approved: readonly MemoryRecord[]
    readonly query?: string
    readonly includeKeys?: boolean
  }): {
    readonly dirMtimeMemo: Map<string, number>
    readonly isCodeDrifted: (record: MemoryRecord) => boolean
    readonly activeSlotProfile: ActiveSlotProfile
    readonly slotProfileKey: string
    readonly codeDriftKey: string
  } {
    const { resolvedView, approved, query, includeKeys = true } = params
    const wsRoot = resolvedView.workspaceId === undefined ? undefined : this.resolveRoot(resolvedView.workspaceId)
    const dirMtimeMemo = new Map<string, number>()
    const driftMemo = new Map<MemoryId, boolean>()
    let partition = this.viewPartitionMemo.get(approved)
    if (partition === undefined) {
      const anchoredWorkspaceRecords: MemoryRecord[] = []
      const workspaceRecords: MemoryRecord[] = []
      for (const record of approved) {
        if (record.scope.kind !== 'workspace') continue
        workspaceRecords.push(record)
        if (
          (record.anchoredPaths !== undefined && record.anchoredPaths.length > 0)
          || (record.globs !== undefined && record.globs.length > 0)
          || record.artifactRef !== undefined
        ) {
          anchoredWorkspaceRecords.push(record)
        }
      }
      partition = { anchoredWorkspaceRecords, workspaceRecords }
      this.viewPartitionMemo.set(approved, partition)
    }

    const driftedIds: string[] = []
    let driftedIdSet: Set<MemoryId> | undefined
    if (wsRoot !== undefined && partition.anchoredWorkspaceRecords.length > 0) {
      for (const record of partition.anchoredWorkspaceRecords) {
        const drifted = this.isRecordCodeDrifted(record, dirMtimeMemo)
        driftMemo.set(record.id, drifted)
        if (drifted) {
          driftedIds.push(record.id)
          driftedIdSet ??= new Set<MemoryId>()
          driftedIdSet.add(record.id)
        }
      }
    }
    const driftedKey = driftedIds.length === 0 ? '' : driftedIds.join(',')
    const isCodeDrifted = (record: MemoryRecord): boolean => {
      if (
        wsRoot === undefined
        || record.scope.kind !== 'workspace'
        || (
          (record.anchoredPaths === undefined || record.anchoredPaths.length === 0)
          && (record.globs === undefined || record.globs.length === 0)
          && record.artifactRef === undefined
        )
      ) {
        return false
      }
      const cached = driftMemo.get(record.id)
      if (cached !== undefined) return cached
      const drifted = this.isRecordCodeDrifted(record, dirMtimeMemo)
      driftMemo.set(record.id, drifted)
      return drifted
    }

    let wsAggregated: ReadonlyMap<CanonicalTechSlot, ReadonlySet<string>>
    const cachedP2 = this.cachedWsP2State
    if (
      cachedP2 !== undefined
      && cachedP2.approvedRef === approved
      && cachedP2.wsRoot === wsRoot
      && cachedP2.livenessVersion === this.livenessVersion
      && cachedP2.driftedKey === driftedKey
    ) {
      wsAggregated = cachedP2.wsAggregated
    } else {
      const built = new Map<CanonicalTechSlot, Set<string>>()
      for (const record of partition.workspaceRecords) {
        if (driftedIdSet?.has(record.id) === true) continue
        const extracted = this.getRecordSlots(record)
        for (const [slot, values] of extracted.entries()) {
          let target = built.get(slot)
          if (target === undefined) {
            target = new Set<string>()
            built.set(slot, target)
          }
          for (const val of values) target.add(val)
        }
      }
      wsAggregated = built
      this.cachedWsP2State = {
        approvedRef: approved,
        wsRoot,
        livenessVersion: this.livenessVersion,
        driftedKey,
        wsAggregated,
      }
    }

    const activeSlotProfile = resolveActiveSlotProfile({
      ...pickDefined({ query, workspaceRoot: wsRoot, manifestCache: wsRoot === undefined ? undefined : this.manifestCache }),
      precomputedWorkspaceSlots: wsAggregated,
    })
    const slotProfileKey = includeKeys ? formatActiveSlotProfileKey(activeSlotProfile) : ''
    const codeDriftKey = includeKeys ? `${String(this.livenessVersion)}|${wsRoot ?? ''}|${driftedKey}` : ''
    return { dirMtimeMemo, isCodeDrifted, activeSlotProfile, slotProfileKey, codeDriftKey }
  }

  /**
   * 清理所有内存缓存与工作区根目录注册表。
   */
  clear(): void {
    this.livenessChecker.invalidate()
    this.manifestCache.invalidate()
    this.workspaceRoots.clear()
    this.cachedWsP2State = undefined
  }
}

/** 轻量递增修订号与异步 `watchChanges` 监听唤醒中心。 */
export class RevisionObserverHub {
  private revision = 0
  private readonly observers = new Set<() => void>()
  private readonly listeners = new Set<() => void>()
  get currentRevision(): number { return this.revision }

  /** 订阅每次修订版本号递增通知，返回幂等取消订阅句柄。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /**
   * 递增修订版本号并唤醒所有挂起的变更观察者与同步订阅者。
   */
  notify(): void {
    this.revision += 1
    for (const observer of [...this.observers]) observer()
    for (const listener of [...this.listeners]) listener()
  }

  /**
   * 监听同 Host 进程内记忆修订序号变化，在取消信号触发时释放挂起监听。
   * @param signal - 监听生命周期取消信号。
   * @returns 初始修订号及后续每次变更的修订号异步序列。
   */
  async * watchChanges(signal: AbortSignal): AsyncIterable<number> {
    let previous: number | undefined
    const active = (): boolean => !signal.aborted
    while (active()) {
      if (previous !== this.revision) {
        previous = this.revision
        yield previous
        continue
      }
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.observers.delete(wake)
          signal.removeEventListener('abort', wake)
          resolve()
        }
        this.observers.add(wake)
        signal.addEventListener('abort', wake, { once: true })
        if (!active()) wake()
      })
    }
  }
}

const CONSOLIDATION_PARSE_FAILURE_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000] as const
const MAX_CONSOLIDATION_BACKOFF_SESSIONS = 256

/** 按 Store 实例生命周期隔离的巩固单飞锁与解析失败退避注册表（绝不使用模块级全局状态）。 */
export class ConsolidationFlightRegistry {
  private readonly inFlight = new Set<string>()
  private readonly parseFailureBackoff = new Map<string, { readonly failures: number; readonly nextRetryAt: number }>()

  /**
   * 判断目标会话当前是否存在同进程内进行中的巩固任务。
   * @param sessionId - 目标会话标识。
   * @returns 当前是否已有正在运行的巩固任务。
   */
  isInFlight(sessionId: string): boolean {
    return this.inFlight.has(sessionId)
  }

  /**
   * 标记目标会话进入同进程内巩固单飞态。
   * @param sessionId - 目标会话标识。
   */
  enterFlight(sessionId: string): void {
    this.inFlight.add(sessionId)
  }

  /**
   * 释放目标会话的同进程内巩固单飞标记。
   * @param sessionId - 目标会话标识。
   */
  leaveFlight(sessionId: string): void {
    this.inFlight.delete(sessionId)
  }

  /**
   * 记录一次巩固解析失败并更新有界指数退避截止时刻。
   * @param sessionKey - 作用域或会话退避键。
   * @param now - 当前时间戳（Unix 毫秒）。
   */
  recordParseFailure(sessionKey: string, now = Date.now()): void {
    const prev = this.parseFailureBackoff.get(sessionKey)
    const failures = (prev?.failures ?? 0) + 1
    const lastDelayIdx = CONSOLIDATION_PARSE_FAILURE_BACKOFF_MS.length - 1
    const delay = CONSOLIDATION_PARSE_FAILURE_BACKOFF_MS[Math.min(failures - 1, lastDelayIdx)] ?? 60 * 60_000
    this.parseFailureBackoff.delete(sessionKey)
    evictMapHead(this.parseFailureBackoff, MAX_CONSOLIDATION_BACKOFF_SESSIONS - 1)
    this.parseFailureBackoff.set(sessionKey, { failures, nextRetryAt: now + delay })
  }

  /**
   * 清除目标会话的解析失败退避窗口。
   * @param sessionKey - 作用域或会话退避键。
   */
  clearParseFailure(sessionKey: string): void {
    this.parseFailureBackoff.delete(sessionKey)
  }

  /**
   * 检查目标会话当前是否仍处于解析失败退避期内。
   * @param sessionKey - 作用域或会话退避键。
   * @param now - 当前时间戳（Unix 毫秒）。
   * @returns 处于退避窗口内时返回 `true`。
   */
  isParseBackedOff(sessionKey: string, now = Date.now()): boolean {
    const entry = this.parseFailureBackoff.get(sessionKey)
    if (entry === undefined) return false
    return now < entry.nextRetryAt
  }

  /** 在 Store 关闭时清空全部单飞与退避状态。 */
  clear(): void {
    this.inFlight.clear()
    this.parseFailureBackoff.clear()
  }
}

/** 记忆写入及替换目标并发控制的可选参数。 */
export type RememberWriteOptions = {
  confirmed?: boolean
  allowTombstoneResurrection?: boolean
  approval?: string
  verifiedSourceText?: string
  expectedTargets?: readonly MemoryId[]
  baseCommitSeq?: number
  allowCoexistIds?: readonly MemoryId[]
  beforeCommit?: () => void
  expectedRev?: number
  policyEpoch?: number
  writeGate?: WriteGateSnapshot
  readonly expectedRecordRev?: ExpectedRecordRevCheck | undefined
}

/** 暂存待审记忆草稿的可选参数。 */
export type ProposeWriteOptions = {
  deferSensitiveConfirmation?: boolean
  draftReason?: MemoryDraft['draftReason']
  conflictPeerIds?: readonly MemoryId[]
  beforeCommit?: () => void
  writeGate?: WriteGateSnapshot
}

/** 单条记忆局部字段或作用域迁移的更新载荷。 */
export type MoveOrPromoteUpdate = {
  readonly domain?: MemoryDomain
  readonly kind?: MemoryKind
  readonly topic?: string
  readonly mastery?: MemoryMastery
  readonly scope?: MemoryScope
  readonly text?: string
}

/** Auto-Dream 离线体检与整理调度选项。 */
export type DreamHygieneOptions = {
  readonly view?: MemoryView
  readonly signal?: AbortSignal
  readonly maxDrafts?: number
  readonly beforeCommit?: () => void
}

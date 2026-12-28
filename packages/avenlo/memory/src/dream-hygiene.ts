/** Auto-Dream 2.0 安全维护草稿暂存器：100% 幂等暂存可人工审阅的合并草稿，绝不静默删除或覆写记忆。 */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { curateAceDeltaMerge } from './ace-curator.ts'
import { refuseSecrets } from './evolution.ts'
import { isAbortError, pickDefined, sameMemoryScope } from './internal-helpers.ts'
import type {
  MemoryDraft,
  MemoryDreamHygieneResult,
  MemoryHealthReport,
  MemoryId,
  MemoryProposal,
  MemoryRecord,
  MemorySource,
} from './types.ts'

/** 单次 Auto-Dream 安全维护默认最多暂存的合并草稿数量。 */
export const MAX_DREAM_HYGIENE_DRAFTS_PER_RUN = 3

const MIN_DREAM_HYGIENE_DRAFTS_PER_RUN = 1
const MAX_DREAM_HYGIENE_DRAFTS_LIMIT = 5
const MAX_MERGED_TEXT_BYTES = 4096
const DREAM_HYGIENE_SOURCE_DETAIL = 'Auto-Dream 记忆冗余合并建议'

/**
 * Auto-Dream 安全维护暂存适配器接口；将健康检查、待审草稿查询与合并暂存与底层存储或远端实现解耦。
 */
export interface DreamHygieneDraftSink {
  /** 获取当前只读记忆健康审计报告。 */
  readonly inspectHealth: () => MemoryHealthReport
  /** 列出当前尚未审批的待审草稿。 */
  readonly listPendingDrafts: () => readonly MemoryDraft[]
  /** 按记忆 ID 读取对应记录，用于验证记录存活状态与作用域一致性。 */
  readonly getRecord: (id: MemoryId) => MemoryRecord | undefined
  /** 将单条安全合并提案暂存为人工可审阅草稿（锁内幂等去重返回 `undefined` 表示已有等价草稿），绝不静默提交或删除原记忆。 */
  readonly stageMergeDraft: (proposal: MemoryProposal, signal: AbortSignal) => Promise<MemoryDraft | undefined>
  /** 可选：列出因反复被更正或忽略而可靠性偏低的程序性记忆 ID（只读诊断，绝不静默删除）。 */
  readonly listLowReliabilityProceduralIds?: () => readonly MemoryId[]
  /** 可选：将持续不可靠的程序性技能安全标为 `stale_suspect`（豁免 `T0_OWNER` 与置顶条目，绝不静默删除）。 */
  readonly demoteFlakyProceduralIds?: (ids: readonly MemoryId[], signal: AbortSignal) => Promise<readonly MemoryId[]>
  /** 可选：列出可清理的零命中过期短期非置顶、非 `T0_OWNER` 记忆 ID。 */
  readonly listExpiredShortTermIds?: () => readonly MemoryId[]
  /** 可选：将长期零命中过期短期记忆移入待审/清理态（绝不静默删除，并豁免 `T0_OWNER`/pinned）。 */
  readonly cleanupExpiredShortTermIds?: (ids: readonly MemoryId[], signal: AbortSignal) => Promise<readonly MemoryId[]>
  /** 可选：判断合并结果正文是否命中已遗忘墓碑，防止 Auto-Dream 复活被删记忆。 */
  readonly isTombstonedText?: (text: string, scope: MemoryRecord['scope']) => boolean
}

/**
 * `runDreamHygieneStaging` 的执行参数。
 */
export interface RunDreamHygieneStagingParams {
  /** 存储或远端侧实现的维护暂存适配器。 */
  readonly sink: DreamHygieneDraftSink
  /** 取消信号；触发后立即中止并向外传播中止异常。 */
  readonly signal: AbortSignal
  /** 单次维护最多暂存的合并草稿数量（自动钳制在 1–5，默认 3）。 */
  readonly maxDrafts?: number
  /** 可选关联会话身份；提供时构造会话来源，否则构造 `owner-ui` 来源。 */
  readonly sessionId?: SessionId
  /** 可选操作标识工厂（仅 `owner-ui` 来源使用，缺省使用 `randomUUID`）。 */
  readonly operationIdFactory?: () => string
}

function clampMaxDrafts(maxDrafts: number | undefined): number {
  if (maxDrafts === undefined || Number.isNaN(maxDrafts)) {
    return MAX_DREAM_HYGIENE_DRAFTS_PER_RUN
  }
  return Math.min(
    MAX_DREAM_HYGIENE_DRAFTS_LIMIT,
    Math.max(MIN_DREAM_HYGIENE_DRAFTS_PER_RUN, Math.floor(maxDrafts)),
  )
}

function isLeaseExpiredError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('consolidation lease expired')
}

function isStaleTargetError(error: unknown): boolean {
  return error instanceof Error && /no longer active|不再有效|不可见|merge requires/iu.test(error.message)
}

function isSafeMergedText(text: string): boolean {
  if (text.length === 0 || Buffer.byteLength(text, 'utf8') > MAX_MERGED_TEXT_BYTES) {
    return false
  }
  try {
    refuseSecrets(text)
    return true
  } catch {
    return false
  }
}

function resolveEligibleCluster(
  sink: DreamHygieneDraftSink,
  memberIds: readonly MemoryId[],
  canonicalId: MemoryId,
): { readonly canonical: MemoryRecord; readonly records: readonly MemoryRecord[] } | undefined {
  const records: MemoryRecord[] = []
  for (const id of memberIds) {
    const record = sink.getRecord(id)
    if (record === undefined || record.status !== 'active') {
      return undefined
    }
    records.push(record)
  }

  const canonical = records.find(record => record.id === canonicalId) ?? records[0]
  if (canonical === undefined) {
    return undefined
  }

  for (const record of records) {
    if (record.category !== canonical.category || !sameMemoryScope(record.scope, canonical.scope)) {
      return undefined
    }
  }

  return { canonical, records }
}

function buildMergeProposal(
  canonical: MemoryRecord,
  memberIds: readonly MemoryId[],
  mergedText: string,
  sessionId: SessionId | undefined,
  operationIdFactory: (() => string) | undefined,
): MemoryProposal {
  const source: MemorySource = sessionId !== undefined
    ? {
      sessionId,
      seqs: [],
      detail: DREAM_HYGIENE_SOURCE_DETAIL,
      nature: 'reported',
    }
    : {
      kind: 'owner-ui',
      operationId: (operationIdFactory ?? randomUUID)(),
      detail: DREAM_HYGIENE_SOURCE_DETAIL,
      nature: 'reported',
    }

  return {
    category: canonical.category,
    text: mergedText,
    scope: { ...canonical.scope },
    merge: [...memberIds],
    trustTier: 'T2_CONSOLIDATED',
    ...pickDefined({ domain: canonical.domain, kind: canonical.kind, topic: canonical.topic }),
    source,
  }
}

/** 判断待审草稿列表中是否已存在与目标聚类等价或重叠的合并/替换草稿。 */
export function hasEquivalentPendingMergeDraft(
  pendingDrafts: readonly MemoryDraft[],
  memberIds: readonly MemoryId[],
): boolean {
  const targetIds = new Set(memberIds)
  if (targetIds.size === 0) return false

  for (const draft of pendingDrafts) {
    if (draft.replaces !== undefined && targetIds.has(draft.replaces)) {
      return true
    }
    if (draft.merge === undefined || draft.merge.length === 0) {
      continue
    }
    const draftMergeIds = new Set(draft.merge)
    let overlap = 0
    for (const id of draftMergeIds) {
      if (targetIds.has(id)) overlap += 1
    }
    if (overlap >= 2 || (draftMergeIds.size === targetIds.size && overlap === targetIds.size)) {
      return true
    }
  }

  return false
}

/** 执行 Auto-Dream 2.0 安全维护暂存：仅暂存可人工审阅的合并草稿，绝不静默删除或覆写记忆。 */
export async function runDreamHygieneStaging(
  params: RunDreamHygieneStagingParams,
): Promise<MemoryDreamHygieneResult> {
  params.signal.throwIfAborted()

  const report = params.sink.inspectHealth()
  const pendingDrafts: MemoryDraft[] = [...params.sink.listPendingDrafts()]
  const maxDrafts = clampMaxDrafts(params.maxDrafts)
  const stagedDrafts: { readonly id: MemoryId; readonly text: string; readonly mergeIds: readonly MemoryId[] }[] = []
  let skippedExisting = 0

  for (const cluster of report.duplicates) {
    if (stagedDrafts.length >= maxDrafts) {
      break
    }
    params.signal.throwIfAborted()

    const memberIds = [...new Set(cluster.memberIds)]
    if (memberIds.length < 2) {
      continue
    }

    if (hasEquivalentPendingMergeDraft(pendingDrafts, memberIds)) {
      skippedExisting += 1
      continue
    }

    const eligible = resolveEligibleCluster(params.sink, memberIds, cluster.canonicalId)
    if (eligible === undefined) {
      continue
    }

    const rawMergedText = cluster.suggestedMergedText.trim()
    if (!isSafeMergedText(rawMergedText)) {
      continue
    }

    const curated = curateAceDeltaMerge(eligible.records, rawMergedText, MAX_MERGED_TEXT_BYTES)
    const mergedText = curated.mergedText
    if (!isSafeMergedText(mergedText) || params.sink.isTombstonedText?.(mergedText, eligible.canonical.scope) === true) {
      continue
    }

    const proposal = buildMergeProposal(
      eligible.canonical,
      memberIds,
      mergedText,
      params.sessionId,
      params.operationIdFactory,
    )

    let staged: MemoryDraft | undefined
    try {
      staged = await params.sink.stageMergeDraft(proposal, params.signal)
    } catch (error) {
      if (params.signal.aborted || isAbortError(error) || isLeaseExpiredError(error)) {
        throw error
      }
      if (isStaleTargetError(error)) {
        continue
      }
      break
    }

    if (staged === undefined) {
      skippedExisting += 1
      continue
    }

    pendingDrafts.push(staged)
    stagedDrafts.push({
      id: staged.id,
      text: staged.text,
      mergeIds: memberIds,
    })
  }

  const flakyProceduralIds = params.sink.listLowReliabilityProceduralIds?.() ?? []
  let demotedFlakyProceduralIds: readonly MemoryId[] = []
  if (flakyProceduralIds.length > 0 && params.sink.demoteFlakyProceduralIds !== undefined) {
    demotedFlakyProceduralIds = await params.sink.demoteFlakyProceduralIds(flakyProceduralIds, params.signal)
  }
  const expiredCandidates = params.sink.listExpiredShortTermIds?.() ?? []
  let expiredShortTermIds: readonly MemoryId[] = expiredCandidates
  if (expiredCandidates.length > 0 && params.sink.cleanupExpiredShortTermIds !== undefined) {
    expiredShortTermIds = await params.sink.cleanupExpiredShortTermIds(expiredCandidates, params.signal)
  }
  const healthMutated = (demotedFlakyProceduralIds.length > 0 && params.sink.demoteFlakyProceduralIds !== undefined)
    || (expiredShortTermIds.length > 0 && params.sink.cleanupExpiredShortTermIds !== undefined)
  const finalReport = healthMutated
    ? params.sink.inspectHealth()
    : report
  return {
    report: finalReport,
    stagedDrafts,
    skippedExisting,
    ...pickDefined({
      flakyProceduralIds: flakyProceduralIds.length > 0 ? flakyProceduralIds : undefined,
      demotedFlakyProceduralIds: demotedFlakyProceduralIds.length > 0 ? demotedFlakyProceduralIds : undefined,
      expiredShortTermIds: expiredShortTermIds.length > 0 ? expiredShortTermIds : undefined,
    }),
  }
}

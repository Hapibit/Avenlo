/** Write gate coordinating evolution intent semantics (`change` vs `correct`) and OCC concurrency (`expectedRev` + `policyEpoch`). */
import { assertExpectedMemoryRevMatches } from './authority-replacement-guards.ts'
import type { EvolutionIntentKind } from './decision-decoder.ts'
import type { MemoryDocument } from './durable.ts'
import { normalizeFactSlotKey, normalizeSlotKeyAlias } from './fsrs.ts'
import { pickDefined } from './internal-helpers.ts'
import type { MemoryId, MemoryRecord, MemoryView, MemoryWriteResult } from './types.ts'

/** 单条目标记录在 `BEGIN IMMEDIATE` 事务内执行的原子 CAS 修订校验条件。 */
export interface ExpectedRecordRevCheck {
  readonly recordId: MemoryId
  readonly expectedRev: string
}

/** 异步巩固或延迟写入前捕获的乐观并发快照（支持全库 `expectedRev`、目标记录级 `targetRecordRevs` 与槽位级 `slotRevs` 校验）。 */
export interface WriteGateSnapshot {
  readonly expectedRev: number
  readonly policyEpoch: number
  readonly capturedAt: string
  /** 细粒度目标级 OCC 快照：映射目标记忆 ID 到捕获时的 `serialNo`（未落盘序号记为 `0`，不存在记为 `-1`）。 */
  readonly targetRecordRevs?: Readonly<Record<string, number>>
  /** 槽位级 OCC 快照：映射规范 `subject::attribute` 槽位键到捕获时的活跃修订水位（无记录记为 `0`），阻断并发无 ID 同槽矛盾绕过 OCC。 */
  readonly slotRevs?: Readonly<Record<string, number>>
  /** 为 `true` 时，跳过无关全局 `expectedRev` 漂移拦截，仅校验 `policyEpoch`、`targetRecordRevs` 与 `slotRevs` 目标集。 */
  readonly targetOnlyRevCheck?: boolean
}

/** 写门控检测到代次或修订漂移时的拒绝原因。 */
export type WriteGateStaleReason = 'policy-epoch-mismatch' | 'rev-drift'

/** 写门控在提交前拦截并发冲突或策略过期时的结构化结果。 */
export interface WriteGateStaleOutcome {
  readonly state: 'stale'
  readonly reason: WriteGateStaleReason
  readonly expectedRev: number
  readonly actualRev: number
  readonly expectedPolicyEpoch: number
  readonly actualPolicyEpoch: number
}

/** 受乐观写门控保护后的写入联合返回类型。 */
export type WriteGateCommitResult = MemoryWriteResult | WriteGateStaleOutcome

/** 写门控检测到 `policyEpoch` 或 `expectedRev` 失效时抛出的结构化错误。 */
export class WriteGateStaleError extends Error {
  /** 结构化状态标识，固定为 `'stale'`。 */
  readonly state = 'stale' as const
  /** 写门控拒绝原因：策略代次失配或修订号漂移。 */
  readonly reason: WriteGateStaleReason
  /** 调用前捕获的预期修订号。 */
  readonly expectedRev: number
  /** 锁内观测到的实际最新修订号。 */
  readonly actualRev: number
  /** 调用前捕获的预期策略代次。 */
  readonly expectedPolicyEpoch: number
  /** 锁内观测到的实际最新策略代次。 */
  readonly actualPolicyEpoch: number
  /** 结构化的只读过期详情，供调用方按 `state: 'stale'` 判定与退避。 */
  readonly outcome: WriteGateStaleOutcome

  constructor(outcome: WriteGateStaleOutcome) {
    super(`memory: write gate stale (${outcome.reason})`)
    this.name = 'WriteGateStaleError'
    this.reason = outcome.reason
    this.expectedRev = outcome.expectedRev
    this.actualRev = outcome.actualRev
    this.expectedPolicyEpoch = outcome.expectedPolicyEpoch
    this.actualPolicyEpoch = outcome.actualPolicyEpoch
    this.outcome = outcome
  }
}

/**
 * 捕获异步模型巩固调用前的提交序号与策略代次基线。
 * @param expectedRev - 当前主存储最新单调提交序号（`commitSeq`）。
 * @param policyEpoch - 当前主存储与会话策略的组合代次（`policyEpoch`）。
 * @returns 不可变乐观并发门控快照。
 */
export function captureWriteGateSnapshot(expectedRev: number, policyEpoch: number): WriteGateSnapshot {
  return {
    expectedRev,
    policyEpoch,
    capturedAt: new Date().toISOString(),
  }
}

/**
 * 从可读提交序号与策略代次的存储对象直接捕获乐观并发门控快照。
 * @param store - 暴露 `getCommitSeq()` 与 `policyEpoch` 的存储实例。
 * @returns 不可变乐观并发门控快照。
 */
export function captureStoreWriteGateSnapshot(store: {
  getCommitSeq(): number
  readonly policyEpoch: number
}): WriteGateSnapshot {
  return captureWriteGateSnapshot(store.getCommitSeq(), store.policyEpoch)
}

/**
 * 同一巩固批内前一条候选成功落盘后，推进门控中的预期 `expectedRev`，同时锁定原始 `policyEpoch`。
 * @param snapshot - 原批门控快照。
 * @param nextRev - 本批前一条写入提交后的最新提交序号。
 * @returns 更新预期修订号后的批内门控快照。
 */
export function advanceWriteGateSnapshotRev(snapshot: WriteGateSnapshot, nextRev: number): WriteGateSnapshot {
  return {
    expectedRev: nextRev,
    policyEpoch: snapshot.policyEpoch,
    capturedAt: snapshot.capturedAt,
    ...pickDefined({
      targetRecordRevs: snapshot.targetRecordRevs,
      slotRevs: snapshot.slotRevs,
      targetOnlyRevCheck: snapshot.targetOnlyRevCheck,
    }),
  }
}

/** 槽位级 OCC 校验所需的最小记录字段切片。 */
export type WriteGateSlotRecordSlice = Pick<MemoryRecord, 'id' | 'serialNo'>
  & Partial<Pick<MemoryRecord, 'status' | 'text' | 'slotKey' | 'domain' | 'kind'>>

const MULTI_RECORD_SLOT_REV_BASE = 4_294_967_296
const SLOT_REV_COUNT_RADIX = 65_536
const MAX_SLOT_REV_COUNT = 65_535

function buildCurrentSlotRevIndex(records: readonly WriteGateSlotRecordSlice[]): Map<string, number> {
  const maxSerialBySlot = new Map<string, number>()
  const countBySlot = new Map<string, number>()
  const addSlot = (key: string, serialNo: number | undefined): void => {
    const prevCount = countBySlot.get(key) ?? 0
    countBySlot.set(key, prevCount + 1)
    const safeSerial = serialNo !== undefined && serialNo > 0 ? serialNo : 0
    const prevMax = maxSerialBySlot.get(key) ?? 0
    if (safeSerial > prevMax) maxSerialBySlot.set(key, safeSerial)
  }
  for (const row of records) {
    if (row.status !== undefined && row.status !== 'active') continue
    let normalized: string | undefined
    if (row.text !== undefined) {
      normalized = normalizeFactSlotKey(row.text, {
        ...pickDefined({ domain: row.domain, kind: row.kind, slotKey: row.slotKey }),
      })
    } else if (row.slotKey !== undefined) {
      normalized = normalizeSlotKeyAlias(row.slotKey)
    }
    if (normalized !== undefined) addSlot(normalized, row.serialNo)
    if (row.slotKey !== undefined && row.slotKey.trim().length > 0) {
      const rawKey = row.slotKey.normalize('NFKC').trim().toLowerCase()
      if (rawKey !== normalized) addSlot(rawKey, row.serialNo)
    }
  }
  const revBySlot = new Map<string, number>()
  for (const [key, count] of countBySlot.entries()) {
    const maxSerial = maxSerialBySlot.get(key) ?? 0
    if (count <= 1) {
      revBySlot.set(key, maxSerial > 0 ? maxSerial : count)
    } else {
      revBySlot.set(key, MULTI_RECORD_SLOT_REV_BASE + maxSerial * SLOT_REV_COUNT_RADIX + Math.min(count, MAX_SLOT_REV_COUNT))
    }
  }
  return revBySlot
}

/**
 * 基于活跃记录计算规范槽位修订号映射（空槽记为 `0`，非空槽取最大正 `serialNo` 或活跃计数）。
 * @param activeRecords - 当前活跃记录切片列表。
 * @param slotKeys - 可选限定需要追踪的槽位键列表；缺省时返回记录中所有已识别槽位。
 * @returns 规范槽位键到当前修订号的只读映射。
 */
export function computeSlotRevs(
  activeRecords: readonly WriteGateSlotRecordSlice[],
  slotKeys?: readonly string[],
): Record<string, number> {
  const index = buildCurrentSlotRevIndex(activeRecords)
  const out: Record<string, number> = {}
  if (slotKeys !== undefined) {
    for (const rawKey of slotKeys) {
      const normalized = normalizeSlotKeyAlias(rawKey)
      if (normalized.length === 0) continue
      out[normalized] = index.get(normalized) ?? index.get(rawKey.normalize('NFKC').trim().toLowerCase()) ?? 0
    }
    return out
  }
  for (const [key, rev] of index.entries()) out[key] = rev
  return out
}

/**
 * 基于批初始门控快照与活跃记录列表，构建仅锁定目标记录 `serialNo` 与可选 `slotRevs`（并保留 `policyEpoch` 全量拦截）的细粒度写门控快照。
 * @param baseGate - 异步巩固启动前捕获的基线门控快照。
 * @param activeRecords - 批启动时观测到的活跃记录快照列表。
 * @param targetIds - 当前候选显式引用或拟演化的目标记录 ID 列表。
 * @param slotKeys - 可选待保护的规范事实槽位键列表（用于阻断并发无 ID 中英同槽矛盾）。
 * @returns 启用 `targetOnlyRevCheck` 的细粒度乐观并发门控快照。
 */
export function buildTargetScopedWriteGate(
  baseGate: WriteGateSnapshot,
  activeRecords: readonly WriteGateSlotRecordSlice[],
  targetIds: readonly MemoryId[],
  slotKeys?: readonly string[],
): WriteGateSnapshot {
  const revById = new Map<string, number>()
  for (const row of activeRecords) {
    revById.set(row.id, row.serialNo ?? 0)
  }
  const targetRecordRevs: Record<string, number> = {}
  for (const id of targetIds) {
    targetRecordRevs[id] = revById.get(id) ?? -1
  }
  const slotRevs = slotKeys !== undefined && slotKeys.length > 0
    ? computeSlotRevs(activeRecords, slotKeys)
    : undefined
  return {
    expectedRev: baseGate.expectedRev,
    policyEpoch: baseGate.policyEpoch,
    capturedAt: baseGate.capturedAt,
    targetOnlyRevCheck: true,
    targetRecordRevs,
    ...pickDefined({ slotRevs }),
  }
}

/**
 * 从写入可选项中提取或合成 `WriteGateSnapshot`；普通未携带门控字段的同步写入返回 `undefined`。
 * 当未提供 `writeGate` 且仅传入 `expectedRev` 或 `policyEpoch` 之一（或传入非法修订/代次数值）时，默认 fail-closed 抛错，
 * 避免静默降级为无并发门控写入。
 * @param options - 可选包含 `writeGate` 或成对 `expectedRev`/`policyEpoch` 的写入选项。
 * @returns 解析出的门控快照；未启用门控保护时返回 `undefined`。
 */
export function resolveWriteGateFromOptions(options?: {
  readonly writeGate?: WriteGateSnapshot | undefined
  readonly expectedRev?: number | undefined
  readonly policyEpoch?: number | undefined
}): WriteGateSnapshot | undefined {
  if (options === undefined) return undefined
  if (options.writeGate !== undefined) return options.writeGate
  const { expectedRev, policyEpoch } = options
  if (expectedRev !== undefined && policyEpoch !== undefined) {
    if (
      !Number.isSafeInteger(expectedRev)
      || expectedRev < 0
      || !Number.isSafeInteger(policyEpoch)
      || policyEpoch < 0
    ) {
      throw new Error('memory: write gate expectedRev and policyEpoch must be non-negative safe integers')
    }
    return captureWriteGateSnapshot(expectedRev, policyEpoch)
  }
  if (expectedRev !== undefined || policyEpoch !== undefined) {
    throw new Error('memory: write gate requires both expectedRev and policyEpoch when writeGate snapshot is omitted')
  }
  return undefined
}

function hasDriftedTargetRecord(
  targetRecordRevs: Readonly<Record<string, number>>,
  records: readonly Pick<MemoryRecord, 'id' | 'status' | 'serialNo'>[],
): boolean {
  const entries = Object.entries(targetRecordRevs)
  if (entries.length === 0) return false
  const byId = new Map<string, Pick<MemoryRecord, 'id' | 'status' | 'serialNo'>>()
  for (const row of records) byId.set(row.id, row)
  for (const [targetId, expectedSerial] of entries) {
    const row = byId.get(targetId)
    if (row === undefined || row.status !== 'active' || (row.serialNo ?? 0) !== expectedSerial) {
      return true
    }
  }
  return false
}

function hasDriftedSlotRev(
  slotRevs: Readonly<Record<string, number>>,
  records: readonly WriteGateSlotRecordSlice[],
): boolean {
  const entries = Object.entries(slotRevs)
  if (entries.length === 0) return false
  const currentBySlot = buildCurrentSlotRevIndex(records)
  for (const [rawSlotKey, expectedSlotRev] of entries) {
    const cleanRaw = rawSlotKey.normalize('NFKC').trim().toLowerCase()
    const normalized = normalizeSlotKeyAlias(cleanRaw)
    const actualSlotRev = currentBySlot.get(normalized) ?? currentBySlot.get(cleanRaw) ?? 0
    if (actualSlotRev !== expectedSlotRev) return true
  }
  return false
}

/**
 * 在持锁原子提交前校验当前 `policyEpoch` 及修订基线是否仍与门控快照一致。
 * 当启用 `targetOnlyRevCheck` 且提供 `records` 时，同时核验 `targetRecordRevs` 与 `slotRevs` 是否漂移。
 * @param snapshot - 异步任务启动前捕获的门控快照。
 * @param current - 锁内观测到的最新修订号、策略代次与可选权威记录列表。
 * @returns 校验通过返回 `{ ok: true }`，发生代次、目标记录或槽位修订漂移时返回结构化 `stale` 拒绝对象。
 */
export function validateWriteGateSnapshot(
  snapshot: WriteGateSnapshot,
  current: {
    readonly actualRev: number
    readonly actualPolicyEpoch: number
    readonly records?: readonly (Pick<MemoryRecord, 'id' | 'status' | 'serialNo'>
      & Partial<Pick<MemoryRecord, 'text' | 'slotKey' | 'domain' | 'kind'>>)[]
  },
): { readonly ok: true } | { readonly ok: false; readonly stale: WriteGateStaleOutcome } {
  if (current.actualPolicyEpoch !== snapshot.policyEpoch) {
    return {
      ok: false,
      stale: {
        state: 'stale',
        reason: 'policy-epoch-mismatch',
        expectedRev: snapshot.expectedRev,
        actualRev: current.actualRev,
        expectedPolicyEpoch: snapshot.policyEpoch,
        actualPolicyEpoch: current.actualPolicyEpoch,
      },
    }
  }
  if (
    current.records !== undefined
    && snapshot.slotRevs !== undefined
    && hasDriftedSlotRev(snapshot.slotRevs, current.records)
  ) {
    return {
      ok: false,
      stale: {
        state: 'stale',
        reason: 'rev-drift',
        expectedRev: snapshot.expectedRev,
        actualRev: current.actualRev,
        expectedPolicyEpoch: snapshot.policyEpoch,
        actualPolicyEpoch: current.actualPolicyEpoch,
      },
    }
  }
  if (snapshot.targetOnlyRevCheck === true) {
    if (
      current.records !== undefined
      && hasDriftedTargetRecord(snapshot.targetRecordRevs ?? {}, current.records)
    ) {
      return {
        ok: false,
        stale: {
          state: 'stale',
          reason: 'rev-drift',
          expectedRev: snapshot.expectedRev,
          actualRev: current.actualRev,
          expectedPolicyEpoch: snapshot.policyEpoch,
          actualPolicyEpoch: current.actualPolicyEpoch,
        },
      }
    }
    return { ok: true }
  }
  if (current.actualRev !== snapshot.expectedRev) {
    return {
      ok: false,
      stale: {
        state: 'stale',
        reason: 'rev-drift',
        expectedRev: snapshot.expectedRev,
        actualRev: current.actualRev,
        expectedPolicyEpoch: snapshot.policyEpoch,
        actualPolicyEpoch: current.actualPolicyEpoch,
      },
    }
  }
  return { ok: true }
}

/**
 * 在已有 `BEGIN IMMEDIATE` 事务内同步核验 `policyEpoch` 与修订基线，过期则直接抛出 `WriteGateStaleError`。
 */
export function checkWriteGateSync(
  snapshot: WriteGateSnapshot,
  diskCommitSeq: number,
  memoryCommitSeq: number,
  document: Pick<MemoryDocument, 'records'>,
  actualPolicyEpoch: number,
): void {
  let maxRecordRev = 0
  for (const row of document.records) {
    if (row.serialNo !== undefined && row.serialNo > maxRecordRev) maxRecordRev = row.serialNo
  }
  const actualRev = Math.max(memoryCommitSeq, diskCommitSeq, maxRecordRev)
  const check = validateWriteGateSnapshot(snapshot, {
    actualRev,
    actualPolicyEpoch,
    records: document.records,
  })
  if (!check.ok) throw new WriteGateStaleError(check.stale)
}

/**
 * 在已有 `BEGIN IMMEDIATE` 事务内对单条目标记录执行原子 `expected_rev` CAS 校验（必要时按主键回退查询 SQLite 冷层）。
 * 目标已被并发取代、遗忘或修订号漂移时 fail-closed 抛出可执行错误。
 */
export function verifyExpectedRecordRevSync(
  check: ExpectedRecordRevCheck,
  document: Pick<MemoryDocument, 'records'>,
  loadColdById?: (id: MemoryId) => MemoryRecord | undefined,
): void {
  const live = document.records.find(row => row.id === check.recordId) ?? loadColdById?.(check.recordId)
  if (live === undefined) {
    throw new Error(
      `memory: 更正版本校验失败（目标记录 ${check.recordId} 不存在或已被移除）。`
      + '下一步建议：该记忆可能已变更，请先重新调用 avenlo_memory_search 核对最新内容与 rev 后再执行 avenlo_memory_correct。',
    )
  }
  if (live.status !== 'active') {
    throw new Error(
      `memory: 更正版本校验失败（目标记录 ${check.recordId} 当前状态为 ${live.status}，非活跃版本）。`
      + '下一步建议：该记忆可能已变更或被更正，请先重新调用 avenlo_memory_search 核对最新内容与 rev 后再执行 avenlo_memory_correct。',
    )
  }
  assertExpectedMemoryRevMatches(check.expectedRev, live)
}

/**
 * 使用显式写门控安全执行带并发保护的写入：遇到 `WriteGateStaleError` 时返回结构化 `stale` 结果而不抛错。
 * @param executeRemember - 执行底层 `store.remember` 写入的回调函数。
 * @param snapshot - 写入前捕获的乐观并发快照。
 * @returns 写入结果或结构化 `{ state: 'stale', ... }` 拒绝对象。
 */
export async function commitWithWriteGate(
  executeRemember: (writeGate: WriteGateSnapshot) => Promise<MemoryWriteResult>,
  snapshot: WriteGateSnapshot,
): Promise<WriteGateCommitResult> {
  try {
    return await executeRemember(snapshot)
  } catch (error: unknown) {
    if (error instanceof WriteGateStaleError) return error.outcome
    throw error
  }
}

/**
 * 校验当前存储快照是否仍与批门控快照一致，防止在途整合在释放 LLM 后继续污染变更后状态。
 * @param store - 暴露 `getCommitSeq()` 与 `policyEpoch` 的存储实例。
 * @param snapshot - 异步任务启动前捕获的门控快照。
 * @returns 一致返回 `{ ok: true }`，否则返回结构化 `stale` 对象。
 */
export function verifyStoreWriteGateBeforeAsyncCommit(
  store: { getCommitSeq(): number; readonly policyEpoch: number },
  snapshot: WriteGateSnapshot,
): { readonly ok: true } | { readonly ok: false; readonly stale: WriteGateStaleOutcome } {
  return validateWriteGateSnapshot(snapshot, {
    actualRev: store.getCommitSeq(),
    actualPolicyEpoch: store.policyEpoch,
  })
}

/**
 * 异步 LLM 返回后，若 `commitSeq` 已由并发提交推进，则合入并发新增活跃记录并推进批门控水位；
 * 同时保留 LLM 提示词见过的旧记录版本，防止被并发替换/删除的旧目标因不可见而被重新写入复活，确保命中目标级 OCC `stale-write-gate`。
 */
export function refreshBatchSnapshotAfterAsyncStep(params: {
  readonly store: { getCommitSeq(): number; listApproved(view: MemoryView): MemoryRecord[] }
  readonly view: MemoryView
  readonly batchGate: WriteGateSnapshot
  readonly preStepSnapshot: readonly MemoryRecord[]
}): {
  readonly activeSnapshot: MemoryRecord[]
  readonly batchGate: WriteGateSnapshot
} {
  const latestSeq = params.store.getCommitSeq()
  if (latestSeq === params.batchGate.expectedRev) {
    return { activeSnapshot: [...params.preStepSnapshot], batchGate: params.batchGate }
  }
  const currentActive = params.store.listApproved(params.view)
  const preById = new Set<MemoryId>(params.preStepSnapshot.map(r => r.id))
  return {
    activeSnapshot: [...params.preStepSnapshot, ...currentActive.filter(r => !preById.has(r.id))],
    batchGate: advanceWriteGateSnapshotRev(params.batchGate, latestSeq),
  }
}

/**
 * 解析一条带替换或合并目标提案的有效演化意图；未显式指定时默认按 `change` 状态变迁处理。
 * @param input - 提案或草稿的演化意图与关联目标。
 * @returns `'change'` 或 `'correct'`。
 */
export function resolveEffectiveEvolutionIntent(input: {
  readonly evolutionIntent?: EvolutionIntentKind | undefined
  readonly replaces?: MemoryId | undefined
  readonly merge?: readonly MemoryId[] | undefined
}): EvolutionIntentKind {
  return input.evolutionIntent ?? 'change'
}

/**
 * 判断一次提交是否属于纠错（`correct`）：用于将错误旧记录标为 `invalidated` 并清理错误情景时间线。
 * @param input - 提案或已提交记录的演化意图。
 * @returns 当显式为 `'correct'` 时返回 `true`。
 */
export function isCorrectionEvolution(input: {
  readonly evolutionIntent?: EvolutionIntentKind | undefined
}): boolean {
  return input.evolutionIntent === 'correct'
}

export type { MemoryRecord, MemoryView }

/** 搭子自动成长演化配置、跨端计数持久化、旧内置假预设清理与成长条目编辑校验辅助。 */
import type { StatementSync } from 'node:sqlite'
import type { CompanionCoreDb } from './core-db-client.ts'
import { detachDanglingParents, sanitizeEvidenceMemoryIds } from './persona-tree.ts'
import { isRecord, isTimestampMs, pickDefined } from './shared.ts'
import type { GrowthId, GrowthTrait, GrowthUpdate, PersonaRecord } from './types.ts'

/** `companion_kv` 中保存自动成长演化配置与跨端计数的键名。 */
export const GROWTH_AUTO_EVOLVE_KV_KEY = 'growth_auto_evolution'
/** 默认开启跨端自动成长演化。 */
export const DEFAULT_GROWTH_AUTO_EVOLVE_ENABLED = true
/** 默认累计多少轮跨端有效对话后自动触发一次成长演化。 */
export const DEFAULT_GROWTH_AUTO_EVOLVE_EVERY = 30
/** 自动成长演化触发轮数下限。 */
export const MIN_GROWTH_AUTO_EVOLVE_EVERY = 10
/** 自动成长演化触发轮数上限。 */
export const MAX_GROWTH_AUTO_EVOLVE_EVERY = 500
/** 最近一次演化结果摘要最大码点长度。 */
export const MAX_GROWTH_EVOLVE_SUMMARY_CHARS = 180
/** 旧版硬编码出厂假成长预设的固定来源标识。 */
export const LEGACY_BUILTIN_GROWTH_SOURCE = '插件内置初始模拟设定'

/** 持久化在 `companion_kv['growth_auto_evolution']` 中的完整状态。 */
export interface GrowthAutoEvolutionState {
  readonly growthAutoEvolveEnabled: boolean
  readonly growthAutoEvolveEvery: number
  readonly growthTurnsSinceLastEvolve: number
  readonly growthLastEvolvedAt?: number
  readonly growthLastEvolveSummary?: string
  /** 已计入跨端对话轮数的最后一条 `qq_chat_messages.id` 水位线（仅内部持久去重，不暴露到 PersonaRecord）。 */
  readonly lastCountedQqMessageId?: number
}

/** 投影到 `PersonaRecord` 上的 5 个跨端成长演化元数据字段。 */
export type PersonaGrowthAutoEvolutionFields = Pick<
  PersonaRecord,
  | 'growthAutoEvolveEnabled'
  | 'growthAutoEvolveEvery'
  | 'growthTurnsSinceLastEvolve'
  | 'growthLastEvolvedAt'
  | 'growthLastEvolveSummary'
>

/** 校验并将自动演化轮数阈值夹紧到 `[10, 500]` 整数区间。 */
export function clampGrowthAutoEvolveEvery(raw: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error('companion: 自动成长演化轮数必须为有限数字。')
  }
  return Math.max(MIN_GROWTH_AUTO_EVOLVE_EVERY, Math.min(MAX_GROWTH_AUTO_EVOLVE_EVERY, Math.round(raw)))
}

/** 返回兼容旧库的默认自动成长演化状态。 */
export function defaultGrowthAutoEvolutionState(): GrowthAutoEvolutionState {
  return {
    growthAutoEvolveEnabled: DEFAULT_GROWTH_AUTO_EVOLVE_ENABLED,
    growthAutoEvolveEvery: DEFAULT_GROWTH_AUTO_EVOLVE_EVERY,
    growthTurnsSinceLastEvolve: 0,
  }
}

function sanitizeSummary(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let cleaned = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  const normalized = cleaned.replaceAll(/\s+/gu, ' ').trim()
  if (normalized.length === 0) return undefined
  const chars = Array.from(normalized)
  return chars.length <= MAX_GROWTH_EVOLVE_SUMMARY_CHARS
    ? normalized
    : chars.slice(0, MAX_GROWTH_EVOLVE_SUMMARY_CHARS).join('')
}

function normalizeAutoEvolutionState(raw: unknown): GrowthAutoEvolutionState {
  if (!isRecord(raw)) return defaultGrowthAutoEvolutionState()
  const enabled = typeof raw['growthAutoEvolveEnabled'] === 'boolean'
    ? raw['growthAutoEvolveEnabled']
    : DEFAULT_GROWTH_AUTO_EVOLVE_ENABLED
  const rawEvery = raw['growthAutoEvolveEvery']
  const every = typeof rawEvery === 'number' && Number.isFinite(rawEvery)
    ? clampGrowthAutoEvolveEvery(rawEvery)
    : DEFAULT_GROWTH_AUTO_EVOLVE_EVERY
  const rawTurns = raw['growthTurnsSinceLastEvolve']
  const turns = typeof rawTurns === 'number' && Number.isFinite(rawTurns) && rawTurns >= 0
    ? Math.trunc(rawTurns)
    : 0
  const rawLastAt = raw['growthLastEvolvedAt']
  const growthLastEvolvedAt = isTimestampMs(rawLastAt) ? Math.trunc(rawLastAt) : undefined
  const growthLastEvolveSummary = sanitizeSummary(raw['growthLastEvolveSummary'])
  const rawQqId = raw['lastCountedQqMessageId']
  const lastCountedQqMessageId = typeof rawQqId === 'number' && Number.isSafeInteger(rawQqId) && rawQqId >= 0
    ? rawQqId
    : undefined
  return {
    growthAutoEvolveEnabled: enabled,
    growthAutoEvolveEvery: every,
    growthTurnsSinceLastEvolve: turns,
    ...pickDefined({ growthLastEvolvedAt, growthLastEvolveSummary, lastCountedQqMessageId }),
  }
}

/** 在当前 SQLite 事务中读取自动成长演化配置与跨端计数（旧库缺失时返回默认值）。 */
export function readGrowthAutoEvolutionInTx(prepare: (sql: string) => StatementSync): GrowthAutoEvolutionState {
  const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(GROWTH_AUTO_EVOLVE_KV_KEY) as { value_json?: unknown } | undefined
  if (typeof row?.value_json !== 'string') return defaultGrowthAutoEvolutionState()
  try {
    return normalizeAutoEvolutionState(JSON.parse(row.value_json))
  } catch (error: unknown) {
    console.warn('[avenlo-companion] malformed growth_auto_evolution kv row reset to default:', error instanceof Error ? error.message : String(error))
    return defaultGrowthAutoEvolutionState()
  }
}

/** 在当前 SQLite 事务中原子写入自动成长演化配置与跨端计数。 */
export function writeGrowthAutoEvolutionInTx(
  prepare: (sql: string) => StatementSync,
  state: GrowthAutoEvolutionState,
  now = Date.now(),
): void {
  const normalized = normalizeAutoEvolutionState(state)
  prepare(
    `INSERT INTO companion_kv (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(GROWTH_AUTO_EVOLVE_KV_KEY, JSON.stringify({ format: 1, ...normalized }), now)
}

/** 将内部自动演化状态投影为公开 `PersonaRecord` 字段集合（不暴露内部 SQLite 水位线）。 */
export function projectAutoEvolutionToPersona(state: GrowthAutoEvolutionState): PersonaGrowthAutoEvolutionFields {
  return {
    growthAutoEvolveEnabled: state.growthAutoEvolveEnabled,
    growthAutoEvolveEvery: state.growthAutoEvolveEvery,
    growthTurnsSinceLastEvolve: state.growthTurnsSinceLastEvolve,
    ...pickDefined({
      growthLastEvolvedAt: state.growthLastEvolvedAt,
      growthLastEvolveSummary: state.growthLastEvolveSummary,
    }),
  }
}

/** 校验 `PersonaRecord` 上可选自动成长演化元数据字段的合法性。 */
export function validateGrowthAutoEvolutionFields(record: PersonaRecord): void {
  if (record.growthAutoEvolveEnabled !== undefined && typeof record.growthAutoEvolveEnabled !== 'boolean') {
    throw new Error('companion: invalid growthAutoEvolveEnabled')
  }
  if (record.growthAutoEvolveEvery !== undefined) {
    if (
      typeof record.growthAutoEvolveEvery !== 'number'
      || !Number.isInteger(record.growthAutoEvolveEvery)
      || record.growthAutoEvolveEvery < MIN_GROWTH_AUTO_EVOLVE_EVERY
      || record.growthAutoEvolveEvery > MAX_GROWTH_AUTO_EVOLVE_EVERY
    ) {
      throw new Error('companion: invalid growthAutoEvolveEvery')
    }
  }
  if (record.growthTurnsSinceLastEvolve !== undefined) {
    if (
      typeof record.growthTurnsSinceLastEvolve !== 'number'
      || !Number.isInteger(record.growthTurnsSinceLastEvolve)
      || record.growthTurnsSinceLastEvolve < 0
    ) {
      throw new Error('companion: invalid growthTurnsSinceLastEvolve')
    }
  }
  if (record.growthLastEvolvedAt !== undefined && !isTimestampMs(record.growthLastEvolvedAt)) {
    throw new Error('companion: invalid growthLastEvolvedAt')
  }
  if (record.growthLastEvolveSummary !== undefined) {
    if (typeof record.growthLastEvolveSummary !== 'string' || Buffer.byteLength(record.growthLastEvolveSummary) > 768) {
      throw new Error('companion: invalid growthLastEvolveSummary')
    }
  }
}

/** 剥离 `persona_base` 不应冗余落盘的自动演化动态字段。 */
export function stripAutoEvolutionFieldsForPersonaBase(
  persona: PersonaRecord,
): Pick<PersonaRecord, 'name' | 'description' | 'style' | 'silent' | 'growthEnabled'> {
  return {
    name: persona.name,
    description: persona.description,
    style: persona.style,
    silent: persona.silent,
    growthEnabled: persona.growthEnabled,
  }
}

/** 判断成长条目是否为旧版硬编码出厂未置顶且无真实记忆证据的假预设行。 */
export function isLegacyBuiltinGrowthSeed(item: GrowthTrait): boolean {
  return item.source === LEGACY_BUILTIN_GROWTH_SOURCE
    && !item.pinned
    && (item.evidenceMemoryIds?.length ?? 0) === 0
}

/** 从历史成长列表中幂等清理旧版硬编码出厂假预设行，保留用户手加/编辑/置顶或带记忆证据的条目。 */
export function stripLegacyBuiltinGrowthSeeds(
  growth: readonly GrowthTrait[],
): { readonly cleaned: GrowthTrait[]; readonly removedCount: number } {
  const kept = growth.filter(item => !isLegacyBuiltinGrowthSeed(item))
  const removedCount = growth.length - kept.length
  if (removedCount === 0) return { cleaned: [...growth], removedCount: 0 }
  return { cleaned: detachDanglingParents(kept), removedCount }
}

/** 在单个 SQLite 写事务内原子更新 `growth_auto_evolution` 并返回提交后的完整状态。 */
export function mutateGrowthAutoEvolutionDb(
  db: CompanionCoreDb,
  updater: (current: GrowthAutoEvolutionState, prepare: (sql: string) => StatementSync) => GrowthAutoEvolutionState | undefined,
  signal?: AbortSignal,
): { readonly state: GrowthAutoEvolutionState; readonly changed: boolean } {
  signal?.throwIfAborted()
  return db.withImmediateTx((_db, prepare) => {
    const current = readGrowthAutoEvolutionInTx(prepare)
    signal?.throwIfAborted()
    const next = updater(current, prepare)
    if (next === undefined) return { state: current, changed: false }
    const normalized = normalizeAutoEvolutionState(next)
    signal?.throwIfAborted()
    writeGrowthAutoEvolutionInTx(prepare, normalized)
    return { state: normalized, changed: true }
  })
}

/** 在 `PersonaRecord` 副本上原地应用单条成长特征编辑并校验父节点无环与证据状态。 */
export function applyGrowthEdit(next: PersonaRecord, id: GrowthId, update: GrowthUpdate): void {
  if (!next.growthEnabled) throw new Error('companion: growth is disabled by the user')
  const item = next.growth.find(entry => entry.id === id)
  if (item === undefined) throw new Error('companion: unknown growth entry')
  const { parentId, evidenceMemoryIds, ...rest } = update
  const trimmedText = rest.text === undefined ? {} : { text: rest.text.trim() }
  Object.assign(item, rest, trimmedText, { updatedAt: Date.now() })
  if (parentId === null) {
    delete item.parentId
  } else if (parentId !== undefined) {
    if (parentId === id) throw new Error('companion: growth parentId cycle detected')
    if (!next.growth.some(entry => entry.id === parentId)) throw new Error('companion: unknown growth parentId')
    item.parentId = parentId
  }
  if (evidenceMemoryIds !== undefined) {
    const sanitized = sanitizeEvidenceMemoryIds(evidenceMemoryIds)
    if (sanitized === undefined) {
      delete item.evidenceMemoryIds
      delete item.evidenceStatus
      delete item.invalidatedEvidenceIds
    } else {
      item.evidenceMemoryIds = sanitized
      item.evidenceStatus = update.evidenceStatus ?? 'grounded'
      delete item.invalidatedEvidenceIds
    }
  } else if (update.evidenceStatus === 'grounded') {
    delete item.invalidatedEvidenceIds
  }
}

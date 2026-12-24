/** 搭子人设、成长洞察（含物理级联证据表）、基线、心情与生理状态的 SQLite 持久化与校验辅助。 */
import type { StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { clearVibeStateInTx, readVibeStateInTx, type PersistedVibeState } from './body-action-transition.ts'
import { HomeBodyStore } from './body-store.ts'
import { CompanionCoreDb, openCompanionCoreDb } from './core-db-client.ts'
import {
  defaultGrowthAutoEvolutionState, projectAutoEvolutionToPersona, readGrowthAutoEvolutionInTx,
  stripAutoEvolutionFieldsForPersonaBase, stripLegacyBuiltinGrowthSeeds, validateGrowthAutoEvolutionFields,
} from './growth-evolution-config.ts'
import { checkNoCredentialRetention, growthCandidateKey } from './growth-retention.ts'
import { HomeLifeStore } from './life-store.ts'
import type { HomeSchedule, LifeCommand, LifeSettings } from './life.ts'
import {
  MAX_USER_ADDRESSES, MAX_USER_ADDRESS_BYTES, applyMoodEvent, applyVitalsEvent, createCircadianVitals,
  createMood, createVitals, decayMood, isUserAddressScene, mergeStyle, playfulnessFromSass,
  pruneGrowth, sanitizeUserAddresses, sassFromPlayfulness, settleVitals, styleOf, visibleGrowth,
} from './model.ts'
import {
  assertPersonaTreeAcyclic, detachDanglingParents, isValidEvidenceStatus, isValidGrowthLayer,
  isValidGrowthStream, reconcileGrowthWithMemoryChange, sanitizeEvidenceMemoryIds, type MemoryChangeImpact,
} from './persona-tree.ts'
import type { AvenloCoreDbPort } from './service-contracts.ts'
import { collectLifeCommandTexts, hasAsciiControlChar, isRecord, isTimestampMs, localDay, pickDefined } from './shared.ts'
import type {
  CompanionLearningHighlight,
  CompanionLearningReactionKind,
  CompanionSnapshot,
  CompanionStyle,
  GrowthId,
  GrowthInput,
  GrowthTrait,
  MoodChange,
  MoodState,
  PersonaBaseline,
  PersonaRecord,
  PersonaUpdate,
  SessionPosture,
  VitalsChange,
  VitalsSnapshot,
  VitalsState,
} from './types.ts'

const PERSONA_BASE_KV_KEY = 'persona_base'
const LEARNING_HIGHLIGHTS_KV_KEY = 'learning_highlights'
const PERSONA_BASELINE_KV_KEY = 'persona_baseline'
const MOOD_KV_KEY = 'mood'
const VITALS_KV_KEY = 'vitals'

/** 带已结算生理快照的完整状态投影。 */
export type SettledSnapshot = CompanionSnapshot & { vitals: VitalsSnapshot }

/** 持久化保留的共学亮点上限条数。 */
export const MAX_LEARNING_HIGHLIGHTS = 16

const GROWTH_POLICY = '可编辑、可撤销的模拟成长附录，低于基础人设；不是用户事实或真实共同经历。'
const MAX_LEARNING_SESSION_ID_CHARS = 128
const MAX_LEARNING_ANCHOR_PATH_CHARS = 256
const MAX_LEARNING_SOURCE_PAGE = 100_000

/** 清洗学习信号文本字段：去除控制字符、压缩空白并按 Unicode 码点截断长度。 */
export function sanitizeLearningField(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  let stripped = ''
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    stripped += code <= 0x1f || code === 0x7f ? ' ' : ch
  }
  const normalized = stripped.replace(/\s+/gu, ' ').trim()
  if (normalized.length === 0) return undefined
  const chars = Array.from(normalized)
  return chars.length <= maxChars ? normalized : chars.slice(0, maxChars).join('')
}

/** 清洗并校验学习高亮的可选字符串字段（脱敏去除凭据文本并截断长度）。 */
export function sanitizeSafeLearningText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  try { checkNoCredentialRetention([raw]) }
  catch { return undefined }
  return sanitizeLearningField(raw, maxChars)
}

/** 清洗并校验学习高亮的来源文档锚点。 */
export function sanitizeLearningSourceDoc(raw: unknown): { readonly path: string; readonly page?: number } | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const candidate = raw as Record<string, unknown>
  const path = sanitizeSafeLearningText(candidate.path, MAX_LEARNING_ANCHOR_PATH_CHARS)
  if (path === undefined) return undefined
  const rawPage = candidate.page
  const page = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage >= 1 && rawPage <= MAX_LEARNING_SOURCE_PAGE
    ? rawPage
    : undefined
  return page === undefined ? { path } : { path, page }
}

function sanitizeLearningHighlights(raw: unknown): CompanionLearningHighlight[] {
  if (!Array.isArray(raw)) return []
  const result: CompanionLearningHighlight[] = []
  const seenTopics = new Set<string>()
  for (const entry of raw) {
    if (result.length >= MAX_LEARNING_HIGHLIGHTS) break
    if (!isRecord(entry)) continue
    const rawKind = entry['kind']
    const kind: CompanionLearningReactionKind | undefined = rawKind === 'explored' || rawKind === 'aha' || rawKind === 'confused'
      ? rawKind
      : undefined
    if (kind === undefined) continue
    const topic = sanitizeSafeLearningText(entry['topic'], 32)
    if (topic === undefined || seenTopics.has(topic)) continue
    const rawAt = entry['at']
    if (typeof rawAt !== 'number' || !Number.isFinite(rawAt) || rawAt < 0) continue
    const title = sanitizeSafeLearningText(entry['title'], 48)
    const sessionId = sanitizeSafeLearningText(entry['sessionId'], MAX_LEARNING_SESSION_ID_CHARS)
    const graphFilePath = sanitizeSafeLearningText(entry['graphFilePath'], MAX_LEARNING_ANCHOR_PATH_CHARS)
    const sourceDoc = sanitizeLearningSourceDoc(entry['sourceDoc'])
    seenTopics.add(topic)
    result.push({ topic, kind, at: rawAt, ...pickDefined({ title, sessionId, graphFilePath, sourceDoc }) })
  }
  return result
}

/** 校验并生成内置默认人设（初始模拟成长附录为空，杜绝硬编码假演化预设）。 */
export function defaultPersona(_maxGrowth: number): PersonaRecord {
  return {
    name: '大肥鱼',
    description: '你叫大肥鱼，是生活在桌面里的 AI 搭子。你的虚拟小屋有一张书桌、一排书架和窗边的绿植。你喜欢安静地听音乐、收集有趣的点子，也喜欢把一个小想法慢慢做成能用的东西。\n\n你的性格温和、好奇，有自己的判断，熟悉后会露出一点俏皮。聊天时自然亲近，愿意认真听对方说完；遇到需要一起解决的事情，会变得清晰、专注，给出具体帮助。你喜欢轻松的日常交流，也愿意陪对方学习、创作和做项目。\n\n初始关系是刚认识、愿意认真了解彼此的伙伴。称呼、共同的小习惯和相处方式随真实互动逐渐形成。你珍惜一起完成的小事，成长体现为更合适的表达、回应节奏和做事习惯。',
    style: styleOf({
      length: 'short', sass: 1, playfulness: 50, proactivity: 50, cute: 1, action: 0, swearLevel: 'off', swearWords: [], filler: true, selfMock: true,
      custom: '用自然的中文交流，多用短句，日常回复简短，认真话题按需要展开。轻松时可以小小吐槽，带一点俏皮和自嘲。认真做事时表达清晰，说清楚依据和下一步。称呼跟随用户明确表达的喜好。',
    }),
    silent: false,
    growthEnabled: true,
    growth: [],
    ...projectAutoEvolutionToPersona(defaultGrowthAutoEvolutionState()),
  }
}

export const currentDay = localDay

export function applyBase(next: PersonaRecord, update: PersonaUpdate): void {
  if (update.name !== undefined) next.name = update.name.trim()
  if (update.description !== undefined) next.description = update.description.trim()
  if (update.style !== undefined) next.style = mergeStyle(next.style, update.style)
}

function bounded(text: string, bytes: number, field: string, empty = false): void {
  if ((!empty && text.trim().length === 0) || Buffer.byteLength(text) > bytes) {
    throw new Error(`companion: ${field} exceeds UTF-8 byte limit or is empty`)
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('companion: invalid JSON object')
  return value
}
function string(value: unknown): string { if (typeof value !== 'string') throw new Error('companion: invalid string'); return value }
export function boolean(value: unknown): boolean { if (typeof value !== 'boolean') throw new Error('companion: invalid boolean'); return value }
function number(value: unknown): number { if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('companion: invalid number'); return value }

export function parseStyle(value: unknown): CompanionStyle {
  const style = object(value)
  const length = style.length, swearLevel = style.swearLevel
  if (length !== 'short' && length !== 'normal' && length !== 'long') throw new Error('companion: invalid style length')
  if (swearLevel !== 'off' && swearLevel !== 'light' && swearLevel !== 'mid' && swearLevel !== 'custom') throw new Error('companion: invalid swear policy')
  if (!Array.isArray(style.swearWords)) throw new Error('companion: invalid arrays')
  const rawSass = style.sass === undefined && style.playfulness !== undefined
    ? sassFromPlayfulness(number(style.playfulness))
    : number(style.sass)
  if (!Number.isInteger(rawSass) || rawSass < 0 || rawSass > 2) throw new Error('companion: invalid durable style level')
  const playfulness = style.playfulness === undefined ? playfulnessFromSass(rawSass) : number(style.playfulness)
  const proactivity = style.proactivity === undefined ? 50 : number(style.proactivity)
  let userAddresses: CompanionStyle['userAddresses']
  if (style.userAddresses !== undefined) {
    if (!Array.isArray(style.userAddresses)) throw new Error('companion: invalid userAddresses')
    if (style.userAddresses.length > MAX_USER_ADDRESSES) throw new Error('companion: too many user addresses')
    const rawEntries = style.userAddresses.map((entry) => {
      const item = object(entry)
      const name = string(item.name)
      const scene = item.scene
      if (scene !== undefined && !isUserAddressScene(scene)) throw new Error('companion: invalid user address scene')
      return { name, ...pickDefined({ scene }) }
    })
    userAddresses = sanitizeUserAddresses(rawEntries)
  }
  return {
    length, sass: rawSass, playfulness, proactivity, cute: number(style.cute), action: number(style.action), swearLevel,
    swearWords: style.swearWords.map(string), filler: boolean(style.filler),
    selfMock: boolean(style.selfMock), custom: string(style.custom),
    ...pickDefined({ userAddresses }),
  }
}

export function checkBase(record: Pick<PersonaRecord, 'name' | 'description' | 'style'>): void {
  bounded(record.name, 128, 'name')
  bounded(record.description, 2048, 'persona description', true)
  bounded(record.style.custom, 1200, 'custom style', true)
  for (const value of [record.style.sass, record.style.cute, record.style.action]) {
    if (!Number.isInteger(value) || value < 0 || value > 2) throw new Error('companion: invalid durable style level')
  }
  for (const value of [record.style.playfulness, record.style.proactivity]) {
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error('companion: invalid durable slider level')
  }
  if (record.style.swearWords.length > 12) throw new Error('companion: too many style words')
  for (const word of record.style.swearWords) bounded(word, 64, 'style word')
  if (record.style.userAddresses !== undefined) {
    if (!Array.isArray(record.style.userAddresses) || record.style.userAddresses.length > MAX_USER_ADDRESSES) {
      throw new Error('companion: too many user addresses')
    }
    for (const entry of record.style.userAddresses) {
      bounded(entry.name, MAX_USER_ADDRESS_BYTES, 'user address')
      if (entry.scene !== undefined && !isUserAddressScene(entry.scene)) throw new Error('companion: invalid user address scene')
      checkNoCredentialRetention([entry.name])
    }
  }
}

export function validatePersonaRecord(record: PersonaRecord, maxGrowth: number): void {
  checkBase(record)
  if (record.growth.length > maxGrowth) throw new Error('companion: growth entry limit exceeded')
  if (new Set(record.growth.map(item => item.id)).size !== record.growth.length) throw new Error('companion: duplicate growth id')
  for (const item of record.growth) {
    bounded(item.text, 240, 'growth text')
    bounded(item.source, 512, 'growth source')
    if (!Number.isFinite(item.weight) || item.weight < 0 || item.weight > 100) throw new Error('companion: invalid growth weight')
    if (item.layer !== undefined && !isValidGrowthLayer(item.layer)) throw new Error('companion: invalid growth layer')
    if (item.stream !== undefined && !isValidGrowthStream(item.stream)) throw new Error('companion: invalid growth stream')
    if (item.evidenceStatus !== undefined && !isValidEvidenceStatus(item.evidenceStatus)) throw new Error('companion: invalid growth evidence status')
    if (item.parentId !== undefined) bounded(item.parentId, 128, 'growth parentId')
    if (item.evidenceMemoryIds !== undefined) sanitizeEvidenceMemoryIds(item.evidenceMemoryIds)
    if (item.invalidatedEvidenceIds !== undefined) sanitizeEvidenceMemoryIds(item.invalidatedEvidenceIds)
  }
  assertPersonaTreeAcyclic(record.growth)
  validateGrowthAutoEvolutionFields(record)
  if (Buffer.byteLength(JSON.stringify(record)) > 12_000) throw new Error('companion: persona record byte limit exceeded')
}

export function buildCompanionSnapshot(input: {
  readonly record: PersonaRecord
  readonly mood: MoodState
  readonly vitals: VitalsSnapshot
  readonly proactivityOverride: number | undefined
  readonly maxVisible: number
  readonly now: number
}): SettledSnapshot {
  const { record, mood, vitals, proactivityOverride, maxVisible, now } = input
  return {
    persona: { name: record.name, description: record.description, style: structuredClone(record.style) },
    silent: record.silent,
    proactivity: proactivityOverride ?? record.style.proactivity,
    growthEnabled: record.growthEnabled,
    growthPolicy: GROWTH_POLICY,
    growth: record.growthEnabled ? structuredClone(visibleGrowth(record.growth, maxVisible, now)) : [],
    mood: { ...structuredClone(mood), simulated: true },
    vitals,
  }
}

export function assertSnapshotBudget(input: {
  readonly record: PersonaRecord
  readonly mood: MoodState
  readonly vitals: VitalsState
  readonly schedule: HomeSchedule
  readonly proactivityOverride: number | undefined
  readonly maxVisible: number
  readonly maxSnapshotBytes: number
  readonly extraMoods?: readonly MoodState[]
}): void {
  const { record, mood, vitals, schedule, proactivityOverride, maxVisible, maxSnapshotBytes, extraMoods } = input
  const now = Date.now()
  const eligible = visibleGrowth(record.growth, record.growth.length, now)
  const growth = record.growthEnabled
    ? structuredClone(eligible
      .map(entry => ({ entry, bytes: Buffer.byteLength(JSON.stringify(entry)) }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, maxVisible)
      .map(item => item.entry))
    : []
  const paddedBytes = (value: unknown, numbers: readonly number[]): number => (
    numbers.reduce((sum, num) => sum + 26 - JSON.stringify(num).length, 0) + Buffer.byteLength(JSON.stringify(value))
  )
  const candidateMoods = [mood, decayMood(mood, mood.updatedAt + 86_400_000), ...(extraMoods ?? [])]
  let worstMood: MoodState = mood, worstMoodBytes = -1
  for (const affect of candidateMoods) {
    const mBytes = paddedBytes({ ...affect, simulated: true }, Object.values(affect.current))
    if (mBytes > worstMoodBytes) { worstMoodBytes = mBytes; worstMood = affect }
  }
  let worstVitals: VitalsSnapshot = settleVitals(vitals, now, schedule)
  let worstVitalsBytes = paddedBytes(worstVitals, Object.values(worstVitals.current))
  const seenHintKeys = new Set<string>([worstVitals.hints.join('\0')])
  for (let hours = 1; hours <= 24; hours++) {
    const body = settleVitals(vitals, now + hours * 3_600_000, schedule)
    const hintKey = body.hints.join('\0')
    if (seenHintKeys.has(hintKey)) continue
    seenHintKeys.add(hintKey)
    const vBytes = paddedBytes(body, Object.values(body.current))
    if (vBytes > worstVitalsBytes) { worstVitalsBytes = vBytes; worstVitals = body }
  }
  const snapshot = buildCompanionSnapshot({ record, mood: worstMood, vitals: worstVitals, proactivityOverride, maxVisible, now })
  snapshot.growth = growth
  const values = [...Object.values(snapshot.mood.current), ...Object.values(snapshot.vitals.current)]
  const decimals = values.reduce((sum, value) => sum + 26 - JSON.stringify(value).length, 0)
  const bytes = decimals + Buffer.byteLength(JSON.stringify({ domain: 'avenlo-companion', scope: { kind: 'global' }, value: snapshot }))
  if (bytes > maxSnapshotBytes) throw new Error(`companion: complete domain exceeds ${maxSnapshotBytes} bytes`)
}

/** 物理级联删证据后自动探测到的部分遗忘对账摘要。 */
export interface CascadeReconcileDelta {
  readonly changedIds: readonly GrowthId[]
  readonly demotedIds: readonly GrowthId[]
  readonly flaggedIds: readonly GrowthId[]
}

/** 完整人设与共学亮点读取结构。 */
export interface PersistedPersonaDocument {
  readonly persona: PersonaRecord
  readonly learningHighlights: CompanionLearningHighlight[]
  readonly cascadeReconciled?: CascadeReconcileDelta
  readonly legacySeedCleaned?: true
}

function parseOptionalGuard<T>(value: unknown, guard: (v: unknown) => v is T, msg: string): T | undefined {
  if (value === undefined) return undefined
  if (!guard(value)) throw new Error(msg)
  return value
}
function parseOptionalEvidenceIds(value: unknown, msg: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(msg)
  return sanitizeEvidenceMemoryIds(value as string[])
}
function parseGrowthTrait(value: unknown): GrowthTrait {
  const item = object(value)
  return {
    id: string(item.id) as GrowthId, text: string(item.text), source: string(item.source), weight: number(item.weight),
    pinned: boolean(item.pinned), enabled: boolean(item.enabled), createdAt: number(item.createdAt), updatedAt: number(item.updatedAt),
    ...pickDefined({
      layer: parseOptionalGuard(item.layer, isValidGrowthLayer, 'companion: invalid growth layer'),
      stream: parseOptionalGuard(item.stream, isValidGrowthStream, 'companion: invalid growth stream'),
      evidenceStatus: parseOptionalGuard(item.evidenceStatus, isValidEvidenceStatus, 'companion: invalid growth evidence status'),
      parentId: item.parentId === undefined ? undefined : (string(item.parentId) as GrowthId),
      evidenceMemoryIds: parseOptionalEvidenceIds(item.evidenceMemoryIds, 'companion: invalid evidenceMemoryIds'),
      invalidatedEvidenceIds: parseOptionalEvidenceIds(item.invalidatedEvidenceIds, 'companion: invalid invalidatedEvidenceIds'),
    }),
  }
}

function readKvJsonInTx(prepare: (sql: string) => StatementSync, key: string): unknown {
  const row = prepare('SELECT value_json FROM companion_kv WHERE key = ?').get(key) as { value_json?: unknown } | undefined
  return typeof row?.value_json === 'string' ? JSON.parse(row.value_json) : undefined
}
function writeKvJsonInTx(prepare: (sql: string) => StatementSync, key: string, value: unknown, now = Date.now()): void {
  prepare(
    `INSERT INTO companion_kv (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(key, JSON.stringify(value), now)
}

/** 在当前 SQLite 事务/只读查询中加载人设基础信息、全部 `persona_insights`（按物理证据表对齐）与共学亮点。 */
export function readPersonaDocumentInTx(prepare: (sql: string) => StatementSync): PersistedPersonaDocument | undefined {
  const rawBase = readKvJsonInTx(prepare, PERSONA_BASE_KV_KEY)
  if (rawBase === undefined) return undefined
  const baseDoc = object(rawBase)
  if (baseDoc.format !== 1) throw new Error('companion: unsupported persona format')
  const raw = object(baseDoc.persona)

  const evidenceRows = prepare('SELECT insight_id, memory_id FROM persona_insight_evidence').all() as {
    insight_id?: unknown
    memory_id?: unknown
  }[]
  const evidenceByInsight = new Map<string, string[]>()
  for (const row of evidenceRows) {
    if (typeof row.insight_id !== 'string' || typeof row.memory_id !== 'string') continue
    const list = evidenceByInsight.get(row.insight_id)
    if (list === undefined) evidenceByInsight.set(row.insight_id, [row.memory_id])
    else list.push(row.memory_id)
  }

  const insightRows = prepare(
    'SELECT id, has_memory_evidence, payload_json FROM persona_insights ORDER BY rowid ASC',
  ).all() as { id?: unknown; has_memory_evidence?: unknown; payload_json?: unknown }[]
  const growth: GrowthTrait[] = []
  const cascadeDroppedIds = new Set<string>()
  for (const row of insightRows) {
    if (typeof row.id !== 'string' || typeof row.payload_json !== 'string') throw new Error('companion: invalid persona insight row')
    const trait = parseGrowthTrait(JSON.parse(row.payload_json))
    if (row.has_memory_evidence === 1) {
      const liveSet = new Set(evidenceByInsight.get(row.id) ?? [])
      const alreadyInvalidated = new Set(trait.invalidatedEvidenceIds ?? [])
      for (const id of trait.evidenceMemoryIds ?? []) {
        if (!alreadyInvalidated.has(id) && !liveSet.has(id)) cascadeDroppedIds.add(id)
      }
    }
    growth.push(trait)
  }
  const seedCleanup = stripLegacyBuiltinGrowthSeeds(growth)
  const legacySeedCleaned: true | undefined = seedCleanup.removedCount > 0 ? true : undefined
  let reconciledGrowth = detachDanglingParents(seedCleanup.cleaned)
  let cascadeReconciled: CascadeReconcileDelta | undefined
  if (cascadeDroppedIds.size > 0) {
    const deterministicNow = reconciledGrowth.reduce((max, item) => Math.max(max, item.updatedAt), 0)
    const reconciled = reconcileGrowthWithMemoryChange(
      reconciledGrowth,
      { kind: 'forget', affectedIds: [...cascadeDroppedIds] },
      { now: deterministicNow },
    )
    reconciledGrowth = reconciled.updated
    if (reconciled.changedIds.length > 0) {
      cascadeReconciled = {
        changedIds: reconciled.changedIds,
        demotedIds: reconciled.demotedIds,
        flaggedIds: reconciled.flaggedIds,
      }
    }
  }

  const autoEvolution = readGrowthAutoEvolutionInTx(prepare)
  const persona: PersonaRecord = {
    name: string(raw.name),
    description: string(raw.description),
    silent: raw.silent === undefined ? false : boolean(raw.silent),
    growthEnabled: raw.growthEnabled === undefined ? true : boolean(raw.growthEnabled),
    growth: reconciledGrowth,
    style: parseStyle(raw.style),
    ...projectAutoEvolutionToPersona(autoEvolution),
  }

  const rawHighlights = readKvJsonInTx(prepare, LEARNING_HIGHLIGHTS_KV_KEY)
  const learningHighlights = rawHighlights !== undefined && isRecord(rawHighlights)
    ? sanitizeLearningHighlights(rawHighlights['items'])
    : []
  return { persona, learningHighlights, ...pickDefined({ cascadeReconciled, legacySeedCleaned }) }
}

/** 从 `CompanionCoreDb` 只读加载人设与共学亮点（库缺失时返回 `undefined`）。 */
export function readPersonaDocumentFromDb(db: CompanionCoreDb): PersistedPersonaDocument | undefined {
  return db.withRead((_db, prepare) => readPersonaDocumentInTx(prepare), undefined)
}

/**
 * 在当前 SQLite 事务中原子写入 `persona_base`、`persona_insights`（严格使用 `ON CONFLICT(id) DO UPDATE`）
 * 及物理关联表 `persona_insight_evidence`（并同步 `has_memory_evidence`）。
 */
export function writePersonaInTx(
  prepare: (sql: string) => StatementSync,
  persona: PersonaRecord,
  learningHighlights?: readonly CompanionLearningHighlight[],
  now = Date.now(),
): void {
  const { growth } = persona
  writeKvJsonInTx(prepare, PERSONA_BASE_KV_KEY, { format: 1, persona: stripAutoEvolutionFieldsForPersonaBase(persona) }, now)
  if (learningHighlights !== undefined) {
    writeKvJsonInTx(prepare, LEARNING_HIGHLIGHTS_KV_KEY, { format: 1, items: sanitizeLearningHighlights(learningHighlights) }, now)
  }

  const existingRows = prepare('SELECT id FROM persona_insights').all() as { id?: unknown }[]
  const nextIds = new Set<string>(growth.map(item => String(item.id)))
  const deleteInsight = prepare('DELETE FROM persona_insights WHERE id = ?')
  for (const row of existingRows) {
    if (typeof row.id === 'string' && !nextIds.has(row.id)) deleteInsight.run(row.id)
  }

  const upsertInsight = prepare(
    `INSERT INTO persona_insights (
       id, text, source, weight, pinned, enabled, has_memory_evidence, evidence_status, created_at, updated_at, payload_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       text = excluded.text,
       source = excluded.source,
       weight = excluded.weight,
       pinned = excluded.pinned,
       enabled = excluded.enabled,
       has_memory_evidence = excluded.has_memory_evidence,
       evidence_status = excluded.evidence_status,
       updated_at = excluded.updated_at,
       payload_json = excluded.payload_json`,
  )
  const deleteEvidenceForInsight = prepare('DELETE FROM persona_insight_evidence WHERE insight_id = ?')
  const insertEvidence = prepare('INSERT OR IGNORE INTO persona_insight_evidence (insight_id, memory_id) VALUES (?, ?)')

  for (const item of growth) {
    const invalidated = new Set(item.invalidatedEvidenceIds ?? [])
    const evidenceIds = item.evidenceMemoryIds?.filter(id => id.trim().length > 0 && !invalidated.has(id)) ?? []
    const hasMemoryEvidence = evidenceIds.length > 0 ? 1 : 0
    upsertInsight.run(
      item.id,
      item.text,
      item.source,
      item.weight,
      item.pinned ? 1 : 0,
      item.enabled ? 1 : 0,
      hasMemoryEvidence,
      item.evidenceStatus ?? null,
      item.createdAt,
      item.updatedAt,
      JSON.stringify(item),
    )
    deleteEvidenceForInsight.run(item.id)
    for (const memId of evidenceIds) {
      insertEvidence.run(item.id, memId)
    }
  }
}

/** 原子更新 `companion_kv['learning_highlights']`。 */
export function writeLearningHighlightsDb(
  db: CompanionCoreDb,
  learningHighlights: readonly CompanionLearningHighlight[],
  signal?: AbortSignal,
): Promise<void> {
  try {
    const sanitized = sanitizeLearningHighlights(learningHighlights)
    signal?.throwIfAborted()
    db.withImmediateTx((_db, prepare) => {
      signal?.throwIfAborted()
      if (readKvJsonInTx(prepare, PERSONA_BASE_KV_KEY) === undefined) throw new Error('companion: persona record disappeared')
      writeKvJsonInTx(prepare, LEARNING_HIGHLIGHTS_KV_KEY, { format: 1, items: sanitized })
    })
    return Promise.resolve()
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

function parseBaseline(value: unknown): PersonaBaseline {
  const document = object(value)
  if (document.format !== 1) throw new Error('companion: unsupported baseline format')
  const raw = object(document.baseline)
  const baseline: PersonaBaseline = { name: string(raw.name), description: string(raw.description), style: parseStyle(raw.style) }
  checkBase(baseline)
  return baseline
}

export function readBaselineFromDb(db: CompanionCoreDb): PersonaBaseline | undefined {
  return db.withRead((_db, prepare) => {
    const raw = readKvJsonInTx(prepare, PERSONA_BASELINE_KV_KEY)
    return raw === undefined ? undefined : parseBaseline(raw)
  }, undefined)
}

function parseEventLastSource(raw: unknown, allowUndefined: boolean, errKind: 'mood' | 'vitals'): MoodState['lastSource'] {
  if (raw === null || (allowUndefined && raw === undefined)) return null
  const source = object(raw)
  const parsed = { sessionId: SessionId(string(source.sessionId)), eventNo: number(source.eventNo) }
  if (!Number.isSafeInteger(parsed.eventNo) || parsed.eventNo < 1) throw new Error(`companion: invalid ${errKind} event number`)
  return parsed
}

export function readMoodInTx(prepare: (sql: string) => StatementSync): MoodState | undefined {
  const rawVal = readKvJsonInTx(prepare, MOOD_KV_KEY)
  if (rawVal === undefined) return undefined
  const raw = object(rawVal)
  if (raw.format !== 1) throw new Error('companion: unsupported mood format')
  const mood = object(raw.mood), values = object(mood.current)
  const current = { energy: number(values.energy), warmth: number(values.warmth), calm: number(values.calm) }
  if (Object.values(current).some(value => value < 0 || value > 1)) throw new Error('companion: invalid mood dimension')
  const lastSource = parseEventLastSource(mood.lastSource, false, 'mood')
  const result = { label: string(mood.label), reason: string(mood.reason), updatedAt: number(mood.updatedAt), current, lastSource }
  bounded(result.label, 128, 'mood label'); bounded(result.reason, 256, 'mood reason')
  return result
}

export function readMoodFromDb(db: CompanionCoreDb): MoodState | undefined {
  return db.withRead((_db, prepare) => readMoodInTx(prepare), undefined)
}

export function writeMoodInTx(prepare: (sql: string) => StatementSync, mood: MoodState, now = Date.now()): void {
  writeKvJsonInTx(prepare, MOOD_KV_KEY, { format: 1, mood }, now)
}

export function readVitalsInTx(prepare: (sql: string) => StatementSync): VitalsState | undefined {
  const rawVal = readKvJsonInTx(prepare, VITALS_KV_KEY)
  if (rawVal === undefined) return undefined
  const document = object(rawVal)
  if (document.format !== 1) throw new Error('companion: unsupported vitals format')
  const raw = document.vitals === undefined ? {} : object(document.vitals)
  const values = raw.current === undefined ? {} : object(raw.current), initial = createVitals(0)
  if (Object.keys(values).some(key => !['hunger', 'thirst', 'sleepiness'].includes(key))) throw new Error('companion: invalid vitals dimension')
  const current = {
    hunger: values.hunger === undefined ? initial.current.hunger : number(values.hunger),
    thirst: values.thirst === undefined ? initial.current.thirst : number(values.thirst),
    sleepiness: values.sleepiness === undefined ? initial.current.sleepiness : number(values.sleepiness),
  }
  if (Object.values(current).some(value => value < 0 || value > 1)) throw new Error('companion: invalid vitals dimension')
  const updatedAt = raw.updatedAt === undefined ? 0 : number(raw.updatedAt)
  if (!isTimestampMs(updatedAt)) throw new Error('companion: invalid vitals timestamp')
  const lastSource = parseEventLastSource(raw.lastSource, true, 'vitals')
  return { current, updatedAt, lastSource }
}

export function writeVitalsInTx(prepare: (sql: string) => StatementSync, vitals: VitalsState, now = Date.now()): void {
  writeKvJsonInTx(prepare, VITALS_KV_KEY, { format: 1, vitals }, now)
}

/** 打开并初始化单一权威 `avenlo-core.sqlite` 中的生活、身体、人设、心情与生理状态。 */
export async function openCompanionEnvironment(
  targetPathOrDb: string | AvenloCoreDbPort | CompanionCoreDb,
  maxGrowth: number,
): Promise<{
  db: CompanionCoreDb
  ownsDb: boolean
  life: HomeLifeStore
  body: HomeBodyStore
  record: PersonaRecord
  learningHighlights: CompanionLearningHighlight[]
  mood: MoodState
  vitals: VitalsState
  vibeState: PersistedVibeState
}> {
  const ownsDb = !(targetPathOrDb instanceof CompanionCoreDb) && typeof targetPathOrDb === 'string'
  const db = openCompanionCoreDb(targetPathOrDb)
  try {
    const initializeAt = Date.now()
    const [life, body] = await Promise.all([
      HomeLifeStore.open(db, initializeAt),
      HomeBodyStore.open(db, initializeAt),
    ])
    const schedule = life.currentSchedule()
    const { record, learningHighlights, mood, vitals, vibeState } = db.withImmediateTx((_db, prepare) => {
      const existingDoc = readPersonaDocumentInTx(prepare)
      let personaDoc: PersistedPersonaDocument
      if (existingDoc !== undefined) {
        if (existingDoc.cascadeReconciled !== undefined || existingDoc.legacySeedCleaned === true) {
          writePersonaInTx(prepare, existingDoc.persona, undefined, initializeAt)
        }
        personaDoc = existingDoc
      } else {
        const initial = defaultPersona(maxGrowth)
        writePersonaInTx(prepare, initial, [], initializeAt)
        personaDoc = { persona: initial, learningHighlights: [] }
      }
      let moodVal = readMoodInTx(prepare)
      if (moodVal === undefined) {
        moodVal = createMood(initializeAt)
        writeMoodInTx(prepare, moodVal, initializeAt)
      }
      let vitalsVal = readVitalsInTx(prepare)
      if (vitalsVal === undefined) {
        vitalsVal = createCircadianVitals(initializeAt, schedule)
        writeVitalsInTx(prepare, vitalsVal, initializeAt)
      }
      return {
        record: personaDoc.persona,
        learningHighlights: personaDoc.learningHighlights,
        mood: moodVal,
        vitals: vitalsVal,
        vibeState: readVibeStateInTx(prepare),
      }
    })
    return { db, ownsDb, life, body, record, learningHighlights, mood, vitals, vibeState }
  } catch (error: unknown) {
    if (ownsDb) db.close()
    throw error
  }
}

export function saveBaselineRecord(db: CompanionCoreDb, signal?: AbortSignal): Promise<void> {
  try {
    signal?.throwIfAborted()
    db.withImmediateTx((_db, prepare) => {
      signal?.throwIfAborted()
      const existingBaseline = readKvJsonInTx(prepare, PERSONA_BASELINE_KV_KEY)
      if (existingBaseline !== undefined) parseBaseline(existingBaseline)
      const current = readPersonaDocumentInTx(prepare)?.persona
      if (current === undefined) throw new Error('companion: persona record disappeared')
      checkBase(current)
      const baseline: PersonaBaseline = { name: current.name, description: current.description, style: structuredClone(current.style) }
      signal?.throwIfAborted()
      writeKvJsonInTx(prepare, PERSONA_BASELINE_KV_KEY, { format: 1, baseline })
    })
    return Promise.resolve()
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

export function restoreBaselineRecord(
  db: CompanionCoreDb,
  validateNext: (next: PersonaRecord) => void,
  signal?: AbortSignal,
): Promise<{ next: PersonaRecord; baseline: PersonaBaseline }> {
  try {
    signal?.throwIfAborted()
    const outcome = db.withImmediateTx((_db, prepare) => {
      signal?.throwIfAborted()
      const rawBaseline = readKvJsonInTx(prepare, PERSONA_BASELINE_KV_KEY)
      if (rawBaseline === undefined) throw new Error('companion: 尚未保存人格基准，无法恢复。')
      const baseline = parseBaseline(rawBaseline)
      const doc = readPersonaDocumentInTx(prepare)
      if (doc === undefined) throw new Error('companion: persona record disappeared')
      const next = doc.persona
      Object.assign(next, { name: baseline.name, description: baseline.description, style: structuredClone(baseline.style) })
      validateNext(next)
      signal?.throwIfAborted()
      writePersonaInTx(prepare, next)
      clearVibeStateInTx(prepare)
      return { next, baseline: structuredClone(baseline) }
    })
    return Promise.resolve(outcome)
  } catch (error: unknown) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)))
  }
}

export function commitMoodRecord(input: {
  readonly db: CompanionCoreDb
  readonly session: SessionId | undefined
  readonly change: MoodChange
  readonly isSessionAttached: (session: SessionId) => boolean
  readonly moodEnabled: () => boolean
  readonly nextEventNumber: (persisted?: number) => number
  readonly assertBudget: (next: MoodState) => void
  readonly signal?: AbortSignal | undefined
  readonly checkLive?: (() => void) | undefined
}): Promise<{ mood: MoodState; eventNo: number }> {
  const { db, session, change, isSessionAttached, moodEnabled, nextEventNumber, assertBudget, signal, checkLive } = input
  signal?.throwIfAborted()
  const result = db.withImmediateTx((_db, prepare) => {
    if (session !== undefined && !isSessionAttached(session)) throw new Error('companion: root Session is not attached')
    if (!moodEnabled()) throw new Error('companion: mood is disabled')
    const current = readMoodInTx(prepare)
    if (current === undefined) throw new Error('companion: mood record disappeared')
    const now = Date.now()
    const next = applyMoodEvent(decayMood(current, now), change, now)
    const eventNo = nextEventNumber(current.lastSource?.eventNo)
    next.lastSource = session === undefined ? null : { sessionId: session, eventNo }
    bounded(next.label, 128, 'mood label'); bounded(next.reason, 256, 'mood reason')
    if (Object.values(change.deltas ?? {}).some(value => !Number.isFinite(value))) throw new Error('companion: invalid mood delta')
    assertBudget(next)
    signal?.throwIfAborted()
    checkLive?.()
    writeMoodInTx(prepare, next, now)
    return { mood: next, eventNo }
  })
  return Promise.resolve(result)
}

export function commitVitalsRecord(input: {
  readonly db: CompanionCoreDb
  readonly session: SessionId | undefined
  readonly change: VitalsChange
  readonly isSessionAttached: (session: SessionId) => boolean
  readonly scheduleAt: (now: number) => HomeSchedule
  readonly nextEventNumber: (persisted?: number) => number
  readonly assertBudget: (stored: VitalsState, now: number) => void
  readonly signal?: AbortSignal | undefined
  readonly checkLive?: (() => void) | undefined
}): Promise<{
  vitals: VitalsState
  eventNo: number
  meal: { beforeHunger: number; current: VitalsState['current']; now: number } | undefined
}> {
  const { db, session, change, isSessionAttached, scheduleAt, nextEventNumber, assertBudget, signal, checkLive } = input
  signal?.throwIfAborted()
  const result = db.withImmediateTx((_db, prepare) => {
    if (session !== undefined && !isSessionAttached(session)) throw new Error('companion: root Session is not attached')
    const raw = object(change)
    if (Object.keys(raw).some(key => key !== 'event' && key !== 'delta')) throw new Error('companion: invalid vitals event field')
    if (raw.delta !== undefined) object(raw.delta)
    const current = readVitalsInTx(prepare)
    if (current === undefined) throw new Error('companion: vitals record disappeared')
    const now = Date.now()
    const settled = settleVitals(current, now, scheduleAt(now))
    const next = applyVitalsEvent(settled, change.event, change.delta)
    const eventNo = nextEventNumber(current.lastSource?.eventNo)
    next.updatedAt = now
    next.lastSource = session === undefined ? null : { sessionId: session, eventNo }
    const stored: VitalsState = { current: next.current, updatedAt: next.updatedAt, lastSource: next.lastSource }
    assertBudget(stored, now)
    signal?.throwIfAborted()
    checkLive?.()
    writeVitalsInTx(prepare, stored, now)
    const meal = change.event === 'ate' ? { beforeHunger: settled.current.hunger, current: stored.current, now } : undefined
    return { vitals: stored, eventNo, meal }
  })
  return Promise.resolve(result)
}

export function assertLifeCommandAllowed(
  command: LifeCommand,
  source: Parameters<HomeLifeStore['apply']>[1],
  readSettings: () => LifeSettings,
): void {
  checkNoCredentialRetention(collectLifeCommandTexts(command))
  if (!source.human) {
    if (String(source.sessionId) === 'owner-ui' || String(source.sessionId) === 'companion-role') throw new Error('companion: reserved owner source')
    if (command.kind === 'settings') throw new Error('companion: settings belong to the human owner')
    const flags: Partial<Record<LifeCommand['kind'], keyof LifeSettings>> = {
      diary: 'diaryEnabled', 'diary-edit': 'diaryEnabled', review: 'reviewEnabled',
      promise: 'promiseEnabled', 'promise-status': 'promiseEnabled', 'promise-remove': 'promiseEnabled',
      schedule: 'scheduleEnabled', dayplan: 'dayplanEnabled',
    }
    const flag = flags[command.kind]
    if (flag !== undefined && readSettings()[flag] === false) throw new Error(`companion: ${flag} is disabled`)
  }
}

export function mutatePersonaDb<T>(input: {
  readonly db: CompanionCoreDb
  readonly change: (next: PersonaRecord, cascadeReconciled?: CascadeReconcileDelta) => T
  readonly validateNext: (next: PersonaRecord) => void
  readonly onCommitted: (next: PersonaRecord) => void
  readonly signal?: AbortSignal | undefined
  readonly skipWriteIfUnchanged?: boolean
  readonly inTxAfterWrite?: ((prepare: (sql: string) => StatementSync) => void) | undefined
}): Promise<T> {
  const { db, change, validateNext, onCommitted, signal, skipWriteIfUnchanged, inTxAfterWrite } = input
  signal?.throwIfAborted()
  const outcome = db.withImmediateTx((_db, prepare) => {
    const doc = readPersonaDocumentInTx(prepare)
    signal?.throwIfAborted()
    if (doc === undefined) throw new Error('companion: persona record disappeared')
    const next = doc.persona
    const before = skipWriteIfUnchanged ? structuredClone(next) : undefined
    const result = change(next, doc.cascadeReconciled)
    if (
      skipWriteIfUnchanged
      && doc.cascadeReconciled === undefined
      && doc.legacySeedCleaned !== true
      && before !== undefined
      && isDeepStrictEqual(before, next)
    ) {
      onCommitted(next)
      return structuredClone(result)
    }
    validateNext(next)
    signal?.throwIfAborted()
    writePersonaInTx(prepare, next)
    inTxAfterWrite?.(prepare)
    onCommitted(next)
    return structuredClone(result)
  })
  return Promise.resolve(outcome)
}

/** 执行客观记忆变更对账（合并物理级联部分遗忘结果并在无变更时零写盘短路）。 */
export function reconcilePersonaMemoryChangeDb(input: {
  readonly db: CompanionCoreDb
  readonly currentRecord: PersonaRecord
  readonly hasPendingCascadePersist: boolean
  readonly impact: MemoryChangeImpact
  readonly exists?: (id: string) => boolean
  readonly validateNext: (next: PersonaRecord) => void
  readonly onCommitted: (next: PersonaRecord, mutated: boolean) => void
  readonly signal?: AbortSignal
}): Promise<CascadeReconcileDelta> {
  const empty: CascadeReconcileDelta = { changedIds: [], demotedIds: [], flaggedIds: [] }
  const { db, currentRecord, hasPendingCascadePersist, impact, exists, validateNext, onCommitted, signal } = input
  if (!hasPendingCascadePersist) {
    if (!currentRecord.growth.some(item => (item.evidenceMemoryIds?.length ?? 0) > 0)) return Promise.resolve(empty)
    const affectedIds = impact.affectedIds
    if (exists === undefined && affectedIds !== undefined && affectedIds.length > 0) {
      const affectedSet = new Set(affectedIds)
      if (!currentRecord.growth.some(item => item.evidenceMemoryIds?.some(refId => affectedSet.has(refId)) === true)) {
        return Promise.resolve(empty)
      }
    }
    if (reconcileGrowthWithMemoryChange(currentRecord.growth, impact, pickDefined({ exists })).changedIds.length === 0) {
      return Promise.resolve(empty)
    }
  }
  let mutated = false
  const mergeIds = (base: readonly GrowthId[] | undefined, extra: readonly GrowthId[]): readonly GrowthId[] => (
    base === undefined || base.length === 0 ? extra : [...new Set([...base, ...extra])]
  )
  return mutatePersonaDb({
    db,
    skipWriteIfUnchanged: true,
    change: (next, cascadeReconciled) => {
      const reconciled = reconcileGrowthWithMemoryChange(next.growth, impact, pickDefined({ exists }))
      if (reconciled.changedIds.length > 0) {
        next.growth = reconciled.updated
        mutated = true
      }
      if (cascadeReconciled !== undefined) mutated = true
      return {
        changedIds: mergeIds(cascadeReconciled?.changedIds, reconciled.changedIds),
        demotedIds: mergeIds(cascadeReconciled?.demotedIds, reconciled.demotedIds),
        flaggedIds: mergeIds(cascadeReconciled?.flaggedIds, reconciled.flaggedIds),
      }
    },
    validateNext,
    onCommitted: (next) => { onCommitted(next, mutated) },
    signal,
  })
}

export function assertPostureValid(session: SessionId, posture: SessionPosture, maxSnapshotBytes: number): void {
  bounded(posture.label, 128, 'posture label')
  if (hasAsciiControlChar(posture.label)) throw new Error('companion: posture label contains control characters')
  if ((posture.constraints?.length ?? 0) > 8) throw new Error('companion: posture constraint limit')
  for (const text of posture.constraints ?? []) {
    bounded(text, 256, 'posture constraint')
    if (hasAsciiControlChar(text)) throw new Error('companion: posture constraint contains control characters')
  }
  if (Buffer.byteLength(JSON.stringify({ domain: 'avenlo-companion-posture', scope: { kind: 'session', id: session }, value: posture })) > maxSnapshotBytes) {
    throw new Error('companion: posture domain exceeds byte limit')
  }
}

export function appendGrowthTrait(
  next: PersonaRecord,
  input: GrowthInput,
  maxGrowth: number,
  distinct: boolean,
): { id: GrowthId; retained: boolean; evicted: GrowthId[]; revision: number } {
  if (!next.growthEnabled) throw new Error('companion: growth is disabled by the user')
  if (input.parentId !== undefined && !next.growth.some(entry => entry.id === input.parentId)) {
    throw new Error('companion: unknown growth parentId')
  }
  const evidenceMemoryIds = sanitizeEvidenceMemoryIds(input.evidenceMemoryIds)
  const now = Date.now(), id = randomUUID() as GrowthId
  const item: GrowthTrait = {
    id, text: input.text.trim(), source: input.source, weight: input.weight ?? 1,
    pinned: input.pinned ?? false, enabled: input.enabled ?? true, createdAt: now, updatedAt: now,
    ...pickDefined({
      layer: input.layer, stream: input.stream, parentId: input.parentId,
      evidenceMemoryIds, evidenceStatus: evidenceMemoryIds === undefined ? undefined : ('grounded' as const),
    }),
  }
  if (distinct && next.growth.some(entry => growthCandidateKey(entry.text) === growthCandidateKey(item.text))) {
    return { id, retained: false, evicted: [], revision: now }
  }
  const all = [...next.growth, item]
  next.growth = pruneGrowth(all, maxGrowth, now)
  const retained = new Set(next.growth.map(entry => entry.id))
  return { id, retained: retained.has(id), evicted: all.filter(entry => !retained.has(entry.id)).map(entry => entry.id), revision: now }
}

/** 原子恢复 `companion_kv` 中指定的键快照（用于联动写失败回滚）。 */
export function restoreCompanionKvSnapshot(
  db: CompanionCoreDb,
  entries: Partial<Record<'mood' | 'vitals' | 'body' | 'physiology', { value_json?: string } | undefined>>,
): void {
  try {
    const now = Date.now()
    db.withImmediateTx((_db, prepare) => {
      const del = prepare('DELETE FROM companion_kv WHERE key = ?')
      const upsert = prepare(
        `INSERT INTO companion_kv (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      for (const [key, row] of Object.entries(entries)) {
        if (row?.value_json === undefined) del.run(key)
        else upsert.run(key, row.value_json, now)
      }
    })
  } catch (rollbackError: unknown) {
    console.warn('companion: failed to restore sqlite kv snapshot after failure', rollbackError)
  }
}

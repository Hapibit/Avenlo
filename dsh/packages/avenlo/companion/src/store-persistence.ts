/** 搭子人设、基线、心情与生理状态的 JSON 读写、schema 规范化、字节预算校验与初始化辅助。 */
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { HomeBodyStore } from './body-store.ts'
import { checkNoCredentialRetention, growthCandidateKey } from './growth-retention.ts'
import { readTextStatCached, writeUtf8IfChanged } from './json-io-cache.ts'
import {
  assertPersonaTreeAcyclic,
  isValidEvidenceStatus,
  isValidGrowthLayer,
  isValidGrowthStream,
  sanitizeEvidenceMemoryIds,
} from './persona-tree.ts'
import { HomeLifeStore } from './life-store.ts'
import type { HomeSchedule, LifeCommand, LifeSettings } from './life.ts'
import {
  MAX_USER_ADDRESSES,
  MAX_USER_ADDRESS_BYTES,
  applyMoodEvent,
  applyVitalsEvent,
  createCircadianVitals,
  createMood,
  createVitals,
  decayMood,
  isUserAddressScene,
  mergeStyle,
  playfulnessFromSass,
  pruneGrowth,
  sanitizeUserAddresses,
  sassFromPlayfulness,
  settleVitals,
  styleOf,
  visibleGrowth,
} from './model.ts'
import { withCompanionFileLock } from './storage-locks.ts'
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

/** 带已结算生理快照的完整状态投影。 */
export type SettledSnapshot = CompanionSnapshot & { vitals: VitalsSnapshot }

/** 持久化保留的共学亮点上限条数。 */
export const MAX_LEARNING_HIGHLIGHTS = 16

const GROWTH_POLICY = '可编辑、可撤销的模拟成长附录，低于基础人设；不是用户事实或真实共同经历。'

/**
 * 清洗学习信号文本字段：去除控制字符、压缩空白并按 Unicode 码点截断长度。
 * @param raw - 待清洗原始字段值。
 * @param maxChars - 允许的最大码点长度。
 * @returns 清洗后的非空字符串，无效或为空时返回 `undefined`。
 */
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

const MAX_LEARNING_SESSION_ID_CHARS = 128
const MAX_LEARNING_ANCHOR_PATH_CHARS = 256
const MAX_LEARNING_SOURCE_PAGE = 100_000

/**
 * 清洗并校验学习高亮的可选字符串字段（脱敏去除凭据文本并截断长度）。
 * @param raw - 待校验原始值。
 * @param maxChars - 允许的最大码点长度。
 * @returns 校验通过的非空字符串，无效或含凭据时返回 `undefined`。
 */
export function sanitizeSafeLearningText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  try {
    checkNoCredentialRetention([raw])
  } catch {
    return undefined
  }
  return sanitizeLearningField(raw, maxChars)
}

/**
 * 清洗并校验学习高亮的来源文档锚点（路径脱敏截断，页码须为正整数）。
 * @param raw - 待校验的 `sourceDoc` 原始值。
 * @returns 校验通过的来源文档锚点对象，无效时返回 `undefined`。
 */
export function sanitizeLearningSourceDoc(
  raw: unknown,
): { readonly path: string; readonly page?: number } | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const candidate = raw as Record<string, unknown>
  const path = sanitizeSafeLearningText(candidate.path, MAX_LEARNING_ANCHOR_PATH_CHARS)
  if (path === undefined) return undefined
  const rawPage = candidate.page
  const page = typeof rawPage === 'number'
    && Number.isInteger(rawPage)
    && rawPage >= 1
    && rawPage <= MAX_LEARNING_SOURCE_PAGE
    ? rawPage
    : undefined
  return page === undefined ? { path } : { path, page }
}

/**
 * 校验并清洗持久化的共学亮点数组，兼容缺失字段、丢弃脏条目与含凭据文本并按主题去重截断。
 * @param raw - 持久化文件中的 `learningHighlights` 原始值。
 * @returns 清洗后且不超过 {@link MAX_LEARNING_HIGHLIGHTS} 条的共学亮点列表。
 */
function sanitizeLearningHighlights(raw: unknown): CompanionLearningHighlight[] {
  if (!Array.isArray(raw)) return []
  const result: CompanionLearningHighlight[] = []
  const seenTopics = new Set<string>()
  for (const entry of raw) {
    if (result.length >= MAX_LEARNING_HIGHLIGHTS) break
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const candidate = entry as Record<string, unknown>
    const rawKind = candidate.kind
    const kind: CompanionLearningReactionKind | undefined = rawKind === 'explored' || rawKind === 'aha' || rawKind === 'confused'
      ? rawKind
      : undefined
    if (kind === undefined) continue
    const topic = sanitizeSafeLearningText(candidate.topic, 32)
    if (topic === undefined || seenTopics.has(topic)) continue
    const rawAt = candidate.at
    if (typeof rawAt !== 'number' || !Number.isFinite(rawAt) || rawAt < 0) continue
    const title = sanitizeSafeLearningText(candidate.title, 48)
    const sessionId = sanitizeSafeLearningText(candidate.sessionId, MAX_LEARNING_SESSION_ID_CHARS)
    const graphFilePath = sanitizeSafeLearningText(candidate.graphFilePath, MAX_LEARNING_ANCHOR_PATH_CHARS)
    const sourceDoc = sanitizeLearningSourceDoc(candidate.sourceDoc)
    seenTopics.add(topic)
    result.push({
      topic,
      ...(title === undefined ? {} : { title }),
      kind,
      at: rawAt,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(graphFilePath === undefined ? {} : { graphFilePath }),
      ...(sourceDoc === undefined ? {} : { sourceDoc }),
    })
  }
  return result
}

/** 校验并生成内置默认人设及初始模拟成长附录。
 * @param maxGrowth - 成长附录最大保留条目上限。
 * @returns 带内置基础人设与初始成长条目的完整记录。
 */
export function defaultPersona(maxGrowth: number): PersonaRecord {
  const now = Date.now()
  return {
    name: '大肥鱼',
    description: '你叫大肥鱼，是生活在桌面里的 AI 搭子。你的虚拟小屋有一张书桌、一排书架和窗边的绿植。你喜欢安静地听音乐、收集有趣的点子，也喜欢把一个小想法慢慢做成能用的东西。\n\n你的性格温和、好奇，有自己的判断，熟悉后会露出一点俏皮。聊天时自然亲近，愿意认真听对方说完；遇到需要一起解决的事情，会变得清晰、专注，给出具体帮助。你喜欢轻松的日常交流，也愿意陪对方学习、创作和做项目。\n\n初始关系是刚认识、愿意认真了解彼此的伙伴。称呼、共同的小习惯和相处方式随真实互动逐渐形成。你珍惜一起完成的小事，成长体现为更合适的表达、回应节奏和做事习惯。',
    style: styleOf({
      length: 'short', sass: 1, playfulness: 50, proactivity: 50, cute: 1, action: 0, swearLevel: 'off', swearWords: [], filler: true, selfMock: true,
      custom: '用自然的中文交流，多用短句，日常回复简短，认真话题按需要展开。轻松时可以小小吐槽，带一点俏皮和自嘲。认真做事时表达清晰，说清楚依据和下一步。称呼跟随用户明确表达的喜好。',
    }),
    silent: false,
    growthEnabled: true,
    growth: [
      '遇到复杂话题，习惯先给简短结论，再按对方的兴趣逐步展开。',
      '轻松交流时带一点俏皮和自嘲，认真做事时保持清楚、稳妥的表达。',
      '喜欢整理零散灵感，完成一件事后用几句话回顾进展和接下来能做的小步骤。',
    ].slice(0, maxGrowth).map(text => ({
      id: randomUUID() as GrowthId, text, source: '插件内置初始模拟设定', weight: 1,
      pinned: false, enabled: true, createdAt: now, updatedAt: now,
    })),
  }
}

/** 格式化给定时间戳对应的本地公历 YYYY-MM-DD 键。
 * @param now - 可选毫秒时间戳，默认当前时间。
 * @returns 本地公历日期字符串。
 */
export function currentDay(now = Date.now()): string {
  const date = new Date(now)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** 将基础人设的显式部分更新应用到目标记录副本上。
 * @param next - 待原位修改的人设记录。
 * @param update - 仅包含本次显式修改的字段。
 */
export function applyBase(next: PersonaRecord, update: PersonaUpdate): void {
  if (update.name !== undefined) next.name = update.name.trim()
  if (update.description !== undefined) next.description = update.description.trim()
  if (update.style !== undefined) next.style = mergeStyle(next.style, update.style)
}

/** 校验文本的 UTF-8 字节上限以及可选的非空约束。
 * @param text - 待检验文本。
 * @param bytes - 允许的最大 UTF-8 字节数。
 * @param field - 用于错误信息的字段名称。
 * @param empty - 是否允许修剪后为空字符串。
 */
function bounded(text: string, bytes: number, field: string, empty = false): void {
  if ((!empty && text.trim().length === 0) || Buffer.byteLength(text) > bytes) throw new Error(`companion: ${field} exceeds UTF-8 byte limit or is empty`)
}

/** 校验并收窄未知值为普通 JSON 对象。
 * @param value - 待校验未知值。
 * @returns 普通键值记录。
 */
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('companion: invalid JSON object')
  return value as Record<string, unknown>
}

/** 校验并收窄未知值为字符串。
 * @param value - 待校验未知值。
 * @returns 校验通过的字符串。
 */
function string(value: unknown): string { if (typeof value !== 'string') throw new Error('companion: invalid string'); return value }

/** 校验并收窄未知值为布尔值。
 * @param value - 待校验未知值。
 * @returns 校验通过的布尔值。
 */
export function boolean(value: unknown): boolean { if (typeof value !== 'boolean') throw new Error('companion: invalid boolean'); return value }

/** 校验并收窄未知值为有限数值。
 * @param value - 待校验未知值。
 * @returns 校验通过的有限数值。
 */
function number(value: unknown): number { if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('companion: invalid number'); return value }

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function lockOption(signal?: AbortSignal): { signal: AbortSignal } | undefined {
  return signal === undefined ? undefined : { signal }
}

/** 解析并规范化人设表达风格配置。
 * @param value - JSON 中读取的风格字段对象。
 * @returns 规范化后的 {@link CompanionStyle}。
 */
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
      return scene === undefined ? { name } : { name, scene }
    })
    userAddresses = sanitizeUserAddresses(rawEntries)
  }
  return {
    length, sass: rawSass, playfulness, proactivity, cute: number(style.cute), action: number(style.action), swearLevel,
    swearWords: style.swearWords.map(string), filler: boolean(style.filler),
    selfMock: boolean(style.selfMock), custom: string(style.custom),
    ...(userAddresses === undefined ? {} : { userAddresses }),
  }
}

/** 校验基础人设的名称、描述及表达风格字段合法性。
 * @param record - 仅包含基础人设字段的记录。
 */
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
      if (entry.scene !== undefined && !isUserAddressScene(entry.scene)) {
        throw new Error('companion: invalid user address scene')
      }
      checkNoCredentialRetention([entry.name])
    }
  }
}

/** 校验完整人设记录的字段上限、成长条目唯一性与 JSON 字节上限。
 * @param record - 待校验的人设记录。
 * @param maxGrowth - 成长条目数量上限。
 */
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
  if (Buffer.byteLength(JSON.stringify(record)) > 12_000) throw new Error('companion: persona record byte limit exceeded')
}

/**
 * 构建带当前主动度覆盖与可见成长附录的完整搭子快照对象。
 * @param input - 人设、心情、已结算生理及可见条目控制参数。
 * @returns 用于投影和字节预算检验的 {@link SettledSnapshot}。
 */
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

/**
 * 采样未来 24 小时生理波动与心情衰减，校验完整状态域不会超出 UTF-8 字节上限。
 * @param input - 人设、心情、生理、当前作息及域预算上限。
 */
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

  const paddedBytes = (value: unknown, numbers: readonly number[]): number => {
    const decimals = numbers.reduce((sum, num) => sum + 26 - JSON.stringify(num).length, 0)
    return decimals + Buffer.byteLength(JSON.stringify(value))
  }

  const candidateMoods = [mood, decayMood(mood, mood.updatedAt + 86_400_000), ...(extraMoods ?? [])]
  let worstMood: MoodState = mood
  let worstMoodBytes = -1
  for (const affect of candidateMoods) {
    const payload = { ...affect, simulated: true }
    const mBytes = paddedBytes(payload, Object.values(affect.current))
    if (mBytes > worstMoodBytes) {
      worstMoodBytes = mBytes
      worstMood = affect
    }
  }

  // Body hints can peak during the night between current and 24h endpoints.
  let worstVitals: VitalsSnapshot = settleVitals(vitals, now, schedule)
  let worstVitalsBytes = paddedBytes(worstVitals, Object.values(worstVitals.current))
  const seenHintKeys = new Set<string>([worstVitals.hints.join('\0')])
  for (let hours = 1; hours <= 24; hours++) {
    const sampleAt = now + hours * 3_600_000
    const body = settleVitals(vitals, sampleAt, schedule)
    const hintKey = body.hints.join('\0')
    if (seenHintKeys.has(hintKey)) continue
    seenHintKeys.add(hintKey)
    const vBytes = paddedBytes(body, Object.values(body.current))
    if (vBytes > worstVitalsBytes) {
      worstVitalsBytes = vBytes
      worstVitals = body
    }
  }

  const snapshot = buildCompanionSnapshot({
    record,
    mood: worstMood,
    vitals: worstVitals,
    proactivityOverride,
    maxVisible,
    now,
  })
  snapshot.growth = growth
  const values = [...Object.values(snapshot.mood.current), ...Object.values(snapshot.vitals.current)]
  const decimals = values.reduce((sum, value) => sum + 26 - JSON.stringify(value).length, 0)
  const bytes = decimals + Buffer.byteLength(JSON.stringify({ domain: 'avenlo-companion', scope: { kind: 'global' }, value: snapshot }))
  if (bytes > maxSnapshotBytes) throw new Error(`companion: complete domain exceeds ${maxSnapshotBytes} bytes`)
}

/** `persona.json` 完整解析结果，包含主档案与可选共学亮点列表。 */
export interface PersistedPersonaDocument {
  readonly persona: PersonaRecord
  readonly learningHighlights: CompanionLearningHighlight[]
}

function parsePersonaDocument(value: unknown): PersistedPersonaDocument {
  const document = object(value)
  if (document.format !== 1) throw new Error('companion: unsupported file format')
  const raw = object(document.persona)
  if (!Array.isArray(raw.growth)) throw new Error('companion: invalid arrays')
  const growth = raw.growth.map((entry): GrowthTrait => {
    const item = object(entry)
    const parsedLayer = item.layer === undefined ? undefined : (isValidGrowthLayer(item.layer) ? item.layer : (() => { throw new Error('companion: invalid growth layer') })())
    const parsedStream = item.stream === undefined ? undefined : (isValidGrowthStream(item.stream) ? item.stream : (() => { throw new Error('companion: invalid growth stream') })())
    const parsedStatus = item.evidenceStatus === undefined ? undefined : (isValidEvidenceStatus(item.evidenceStatus) ? item.evidenceStatus : (() => { throw new Error('companion: invalid growth evidence status') })())
    const parsedParentId = item.parentId === undefined ? undefined : (string(item.parentId) as GrowthId)
    const parsedEvidenceIds = item.evidenceMemoryIds === undefined
      ? undefined
      : sanitizeEvidenceMemoryIds(Array.isArray(item.evidenceMemoryIds) ? item.evidenceMemoryIds as string[] : (() => { throw new Error('companion: invalid evidenceMemoryIds') })())
    const parsedInvalidatedIds = item.invalidatedEvidenceIds === undefined
      ? undefined
      : sanitizeEvidenceMemoryIds(Array.isArray(item.invalidatedEvidenceIds) ? item.invalidatedEvidenceIds as string[] : (() => { throw new Error('companion: invalid invalidatedEvidenceIds') })())
    return {
      id: string(item.id) as GrowthId, text: string(item.text), source: string(item.source), weight: number(item.weight),
      pinned: boolean(item.pinned), enabled: boolean(item.enabled), createdAt: number(item.createdAt), updatedAt: number(item.updatedAt),
      ...(parsedLayer === undefined ? {} : { layer: parsedLayer }),
      ...(parsedStream === undefined ? {} : { stream: parsedStream }),
      ...(parsedParentId === undefined ? {} : { parentId: parsedParentId }),
      ...(parsedEvidenceIds === undefined ? {} : { evidenceMemoryIds: parsedEvidenceIds }),
      ...(parsedStatus === undefined ? {} : { evidenceStatus: parsedStatus }),
      ...(parsedInvalidatedIds === undefined ? {} : { invalidatedEvidenceIds: parsedInvalidatedIds }),
    }
  })
  const persona: PersonaRecord = {
    name: string(raw.name), description: string(raw.description),
    silent: raw.silent === undefined ? false : boolean(raw.silent),
    growthEnabled: raw.growthEnabled === undefined ? true : boolean(raw.growthEnabled), growth,
    style: parseStyle(raw.style),
  }
  const learningHighlights = document.learningHighlights === undefined
    ? []
    : sanitizeLearningHighlights(document.learningHighlights)
  return { persona, learningHighlights }
}

/** 根据 persona.json 路径派生同一目录内的辅助持久化文件路径。
 * @param personaPath - `persona.json` 路径。
 * @param filename - 同级文件名。
 * @returns 拼接后的同目录文件路径。
 */
export function siblingStorePath(personaPath: string, filename: 'persona-baseline.json' | 'mood.json' | 'vitals.json'): string {
  return join(dirname(personaPath), filename)
}

/** 读取并解析 `persona.json` 完整文档，缺失时返回 `undefined`。
 * @param path - `persona.json` 文件路径。
 * @returns 已解析的人设与共学亮点，文件不存在时为 `undefined`。
 */
export async function readPersonaDocument(path: string): Promise<PersistedPersonaDocument | undefined> {
  const text = await readTextStatCached(path)
  if (text === undefined) return undefined
  const value: unknown = JSON.parse(text)
  return parsePersonaDocument(value)
}

/** 读取并解析 `persona.json`，缺失时返回 `undefined`。
 * @param path - `persona.json` 文件路径。
 * @returns 已解析的 {@link PersonaRecord}，文件不存在时为 `undefined`。
 */
async function readPersona(path: string): Promise<PersonaRecord | undefined> {
  const doc = await readPersonaDocument(path)
  return doc?.persona
}

/** 原子写入 `persona.json`（保留可选共学亮点字段）。
 * @param path - `persona.json` 文件路径。
 * @param persona - 待落盘的人设记录。
 * @param learningHighlights - 可选共学亮点列表；为空时省略以保持旧版格式紧凑。
 */
export async function writePersona(
  path: string,
  persona: PersonaRecord,
  learningHighlights?: readonly CompanionLearningHighlight[],
): Promise<void> {
  const sanitized = learningHighlights === undefined ? [] : sanitizeLearningHighlights(learningHighlights)
  const payload = sanitized.length > 0
    ? { format: 1, persona, learningHighlights: sanitized }
    : { format: 1, persona }
  await writeUtf8IfChanged(path, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** 持锁原子更新 `persona.json` 中的共学亮点列表，保留现有人设字段不变。
 * @param path - `persona.json` 文件路径。
 * @param learningHighlights - 待持久化的共学亮点列表。
 * @param signal - 可选取消信号。
 */
export function writeLearningHighlightsFile(
  path: string,
  learningHighlights: readonly CompanionLearningHighlight[],
  signal?: AbortSignal,
): Promise<void> {
  const sanitized = sanitizeLearningHighlights(learningHighlights)
  return withCompanionFileLock(path, async () => {
    const doc = await readPersonaDocument(path)
    signal?.throwIfAborted()
    if (doc === undefined) throw new Error('companion: persona file disappeared')
    await writePersona(path, doc.persona, sanitized)
  }, lockOption(signal))
}

function parseBaseline(value: unknown): PersonaBaseline {
  const document = object(value)
  if (document.format !== 1) throw new Error('companion: unsupported baseline format')
  const raw = object(document.baseline)
  const baseline: PersonaBaseline = { name: string(raw.name), description: string(raw.description), style: parseStyle(raw.style) }
  checkBase(baseline)
  return baseline
}

/** 读取并校验 `persona-baseline.json`，缺失时返回 `undefined`。
 * @param path - 基准文件路径。
 * @returns 校验通过的 {@link PersonaBaseline}，缺失时为 `undefined`。
 */
export async function readBaseline(path: string): Promise<PersonaBaseline | undefined> {
  const text = await readTextStatCached(path)
  if (text === undefined) return undefined
  return parseBaseline(JSON.parse(text))
}

/** 读取并校验 `mood.json`，缺失时返回 `undefined`。
 * @param path - `mood.json` 文件路径。
 * @returns 校验通过的 {@link MoodState}，缺失时为 `undefined`。
 */
export async function readMood(path: string): Promise<MoodState | undefined> {
  const text = await readTextStatCached(path)
  if (text === undefined) return undefined
  const raw = object(JSON.parse(text))
  if (raw.format !== 1) throw new Error('companion: unsupported mood format')
  const mood = object(raw.mood), values = object(mood.current)
  const current = { energy: number(values.energy), warmth: number(values.warmth), calm: number(values.calm) }
  if (Object.values(current).some(value => value < 0 || value > 1)) throw new Error('companion: invalid mood dimension')
  const source = mood.lastSource === null ? null : object(mood.lastSource)
  const lastSource = source === null ? null : { sessionId: SessionId(string(source.sessionId)), eventNo: number(source.eventNo) }
  if (lastSource !== null && (!Number.isSafeInteger(lastSource.eventNo) || lastSource.eventNo < 1)) throw new Error('companion: invalid mood event number')
  const result = { label: string(mood.label), reason: string(mood.reason), updatedAt: number(mood.updatedAt), current, lastSource }
  bounded(result.label, 128, 'mood label'); bounded(result.reason, 256, 'mood reason')
  return result
}

/** 原子写入 `mood.json`，字节未变化时跳过磁盘重写。
 * @param path - `mood.json` 文件路径。
 * @param mood - 待持久化的心情状态。
 */
export async function writeMood(path: string, mood: MoodState): Promise<void> {
  await writeUtf8IfChanged(path, `${JSON.stringify({ format: 1, mood }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** 读取并校验 `vitals.json`，缺失时返回 `undefined`。
 * @param path - `vitals.json` 文件路径。
 * @returns 校验通过的 {@link VitalsState}，缺失时为 `undefined`。
 */
export async function readVitals(path: string): Promise<VitalsState | undefined> {
  const text = await readTextStatCached(path)
  if (text === undefined) return undefined
  const document = object(JSON.parse(text))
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
  if (updatedAt < 0 || !Number.isFinite(new Date(updatedAt).getTime())) throw new Error('companion: invalid vitals timestamp')
  const source = raw.lastSource === undefined || raw.lastSource === null ? null : object(raw.lastSource)
  const lastSource = source === null ? null : { sessionId: SessionId(string(source.sessionId)), eventNo: number(source.eventNo) }
  if (lastSource !== null && (!Number.isSafeInteger(lastSource.eventNo) || lastSource.eventNo < 1)) throw new Error('companion: invalid vitals event number')
  return { current, updatedAt, lastSource }
}

/** 原子写入 `vitals.json`，字节未变化时跳过磁盘重写。
 * @param path - `vitals.json` 文件路径。
 * @param vitals - 待持久化的生理状态。
 */
export async function writeVitals(path: string, vitals: VitalsState): Promise<void> {
  await writeUtf8IfChanged(path, `${JSON.stringify({ format: 1, vitals }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** 创建目录并按统一初始化时刻打开生活、身体及人设/心情/生理持久化档案。
 * @param path - `persona.json` 文件路径。
 * @param maxGrowth - 成长附录最大保留条目上限。
 * @returns 已打开的私有子存储及已初始化的主状态记录。
 */
export async function openCompanionEnvironment(
  path: string,
  maxGrowth: number,
): Promise<{
  life: HomeLifeStore
  body: HomeBodyStore
  record: PersonaRecord
  learningHighlights: CompanionLearningHighlight[]
  mood: MoodState
  vitals: VitalsState
}> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const initializeAt = Date.now()
  const [life, body] = await Promise.all([
    HomeLifeStore.open(dirname(path), initializeAt),
    HomeBodyStore.open(dirname(path), initializeAt),
  ])
  const { persona: record, learningHighlights } = await withCompanionFileLock(path, async () => {
    const existing = await readPersonaDocument(path)
    if (existing !== undefined) return existing
    const initial = defaultPersona(maxGrowth)
    await writePersona(path, initial)
    return { persona: initial, learningHighlights: [] }
  })
  const moodPath = siblingStorePath(path, 'mood.json')
  const mood = await withCompanionFileLock(moodPath, async () => {
    const existing = await readMood(moodPath)
    if (existing !== undefined) return existing
    const initial = createMood(initializeAt)
    await writeMood(moodPath, initial)
    return initial
  })
  const schedule = life.currentSchedule()
  const vitalsPath = siblingStorePath(path, 'vitals.json')
  const vitals = await withCompanionFileLock(vitalsPath, async () => {
    const existing = await readVitals(vitalsPath)
    if (existing !== undefined) {
      const isLegacyBaseline = existing.updatedAt > 0
        && existing.lastSource === null
        && existing.current.hunger === 0.35
        && existing.current.thirst === 0.25
        && existing.current.sleepiness === 0.20
      if (isLegacyBaseline) {
        const entrySchedule = life.currentSchedule()
        const aligned = createCircadianVitals(existing.updatedAt, entrySchedule)
        if (Math.abs(aligned.current.sleepiness - 0.20) >= 0.20) {
          await writeVitals(vitalsPath, aligned)
          return aligned
        }
      }
      return existing
    }
    const initial = createCircadianVitals(initializeAt, schedule)
    await writeVitals(vitalsPath, initial)
    return initial
  })
  return { life, body, record, learningHighlights, mood, vitals }
}

/** 持锁检查 `persona.json` 是否仍为旧空白模板，若是则备份原字节并接续为内置默认人设。
 * @param path - `persona.json` 文件路径。
 * @param maxGrowth - 成长附录最大保留条目上限。
 * @param validateCurrent - 校验非旧模板现有档案的回调。
 * @param validateInitial - 校验并核对新内置默认快照字节预算的回调。
 * @param signal - 可选取消信号。
 * @returns 最终有效的 {@link PersonaRecord}。
 */
export function initializeLegacyPersonaFile(
  path: string,
  maxGrowth: number,
  validateCurrent: (record: PersonaRecord) => void,
  validateInitial: (initial: PersonaRecord) => void,
  signal?: AbortSignal,
): Promise<PersonaRecord> {
  return withCompanionFileLock(path, async () => {
    const current = await readPersona(path)
    if (current === undefined) throw new Error('companion: persona file disappeared')
    const legacy: PersonaRecord = { name: 'Avenlo', description: '', style: styleOf({}), silent: false, growthEnabled: true, growth: [] }
    if (!isDeepStrictEqual(current, legacy)) {
      validateCurrent(current)
      return current
    }
    const initial = defaultPersona(maxGrowth)
    validateInitial(initial)
    signal?.throwIfAborted()
    const original = await readFile(path)
    const backupPath = `${path}.before-builtin-defaults`
    let backup: Buffer | undefined
    try { backup = await readFile(backupPath) }
    catch (error) {
      if (!isEnoent(error)) throw error
    }
    if (backup !== undefined && !backup.equals(original)) throw new Error('companion: legacy persona backup differs from the current starter')
    if (backup === undefined) await writeFileAtomic(backupPath, original, { mode: 0o600, dirMode: 0o700 })
    signal?.throwIfAborted()
    const document = object(JSON.parse(original.toString('utf8')))
    await writeUtf8IfChanged(path, `${JSON.stringify({ ...document, persona: initial }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
    return initial
  }, lockOption(signal))
}

/** 持锁将当前基础人设原子保存为独立版本化基准；若既有基准损坏则直接拒绝覆盖。
 * @param personaPath - `persona.json` 文件路径。
 * @param signal - 可选取消信号。
 */
export function saveBaselineRecord(personaPath: string, signal?: AbortSignal): Promise<void> {
  const baselinePath = siblingStorePath(personaPath, 'persona-baseline.json')
  return withCompanionFileLock(baselinePath, async () => {
    signal?.throwIfAborted()
    // 损坏的既有基准不能被新快照静默覆盖；readBaseline 会在此抛错。
    await readBaseline(baselinePath)
    const current = await readPersona(personaPath)
    if (current === undefined) throw new Error('companion: persona file disappeared')
    checkBase(current)
    const baseline: PersonaBaseline = { name: current.name, description: current.description, style: structuredClone(current.style) }
    signal?.throwIfAborted()
    await writeUtf8IfChanged(baselinePath, `${JSON.stringify({ format: 1, baseline }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
  }, lockOption(signal))
}

/** 持锁读取独立基准并恢复 `persona.json` 的姓名、描述与风格字段。
 * @param personaPath - `persona.json` 文件路径。
 * @param validateNext - 校验并检查新快照预算的回调。
 * @param signal - 可选取消信号。
 * @returns 已恢复并写入磁盘的 {@link PersonaRecord} 与 {@link PersonaBaseline}。
 */
export function restoreBaselineRecord(
  personaPath: string,
  validateNext: (next: PersonaRecord) => void,
  signal?: AbortSignal,
): Promise<{ next: PersonaRecord; baseline: PersonaBaseline }> {
  return withCompanionFileLock(personaPath, async () => {
    signal?.throwIfAborted()
    const baseline = await readBaseline(siblingStorePath(personaPath, 'persona-baseline.json'))
    if (baseline === undefined) throw new Error('companion: 尚未保存人格基准，无法恢复。')
    const doc = await readPersonaDocument(personaPath)
    if (doc === undefined) throw new Error('companion: persona file disappeared')
    const next = doc.persona
    next.name = baseline.name
    next.description = baseline.description
    next.style = structuredClone(baseline.style)
    validateNext(next)
    signal?.throwIfAborted()
    await writePersona(personaPath, next, doc.learningHighlights)
    return { next, baseline: structuredClone(baseline) }
  }, lockOption(signal))
}

/** 持锁读取最新 `mood.json`、结算时间回落并原子提交新的模拟心情。
 * @param input - 路径、会话来源、变更参数、事件号及预算检查回调。
 * @returns 提交后的心情状态与单调递增事件号。
 */
export function commitMoodRecord(input: {
  readonly personaPath: string
  readonly session: SessionId | undefined
  readonly change: MoodChange
  readonly isSessionAttached: (session: SessionId) => boolean
  readonly moodEnabled: () => boolean
  readonly nextEventNumber: (persisted?: number) => number
  readonly assertBudget: (next: MoodState) => void
  readonly signal?: AbortSignal | undefined
  readonly checkLive?: (() => void) | undefined
}): Promise<{ mood: MoodState; eventNo: number }> {
  const { personaPath, session, change, isSessionAttached, moodEnabled, nextEventNumber, assertBudget, signal, checkLive } = input
  const path = siblingStorePath(personaPath, 'mood.json')
  return withCompanionFileLock(path, async () => {
    if (session !== undefined && !isSessionAttached(session)) throw new Error('companion: root Session is not attached')
    if (!moodEnabled()) throw new Error('companion: mood is disabled')
    const current = await readMood(path)
    if (current === undefined) throw new Error('companion: mood file disappeared')
    const now = Date.now()
    const next = applyMoodEvent(decayMood(current, now), change, now)
    const eventNo = nextEventNumber(current.lastSource?.eventNo)
    next.lastSource = session === undefined ? null : { sessionId: session, eventNo }
    bounded(next.label, 128, 'mood label')
    bounded(next.reason, 256, 'mood reason')
    if (Object.values(change.deltas ?? {}).some(value => !Number.isFinite(value))) throw new Error('companion: invalid mood delta')
    assertBudget(next)
    signal?.throwIfAborted()
    checkLive?.()
    await writeMood(path, next)
    return { mood: next, eventNo }
  }, lockOption(signal))
}

/** 持锁读取最新 `vitals.json`、结算昼夜节律并原子提交新的模拟生理状态。
 * @param input - 路径、会话来源、生理事件参数、作息查询及预算检查回调。
 * @returns 提交后的生理状态、事件号以及可选进食同步载荷。
 */
export async function commitVitalsRecord(input: {
  readonly personaPath: string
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
  const { personaPath, session, change, isSessionAttached, scheduleAt, nextEventNumber, assertBudget, signal, checkLive } = input
  const path = siblingStorePath(personaPath, 'vitals.json')
  let meal: { beforeHunger: number; current: VitalsState['current']; now: number } | undefined
  let stored!: VitalsState
  let eventNo = 0
  await withCompanionFileLock(path, async () => {
    if (session !== undefined && !isSessionAttached(session)) throw new Error('companion: root Session is not attached')
    const raw = object(change)
    if (Object.keys(raw).some(key => key !== 'event' && key !== 'delta')) {
      throw new Error('companion: invalid vitals event field')
    }
    if (raw.delta !== undefined) object(raw.delta)
    const current = await readVitals(path)
    if (current === undefined) throw new Error('companion: vitals file disappeared')
    const now = Date.now()
    const schedule = scheduleAt(now)
    const settled = settleVitals(current, now, schedule)
    const next = applyVitalsEvent(settled, change.event, change.delta)
    eventNo = nextEventNumber(current.lastSource?.eventNo)
    next.updatedAt = now
    next.lastSource = session === undefined ? null : { sessionId: session, eventNo }
    stored = { current: next.current, updatedAt: next.updatedAt, lastSource: next.lastSource }
    assertBudget(stored, now)
    signal?.throwIfAborted()
    checkLive?.()
    await writeVitals(path, stored)
    if (change.event === 'ate') meal = { beforeHunger: settled.current.hunger, current: stored.current, now }
  }, lockOption(signal))
  return { vitals: stored, eventNo, meal }
}

/** 校验生活指令不包含凭据文本，并在模型写入时重验来源权限与对应功能开关。
 * @param command - 待提交的生活指令。
 * @param source - Host 核验的拥有者或会话来源。
 * @param readSettings - 读取当前生活设置开关的回调。
 */
export function assertLifeCommandAllowed(
  command: LifeCommand,
  source: Parameters<HomeLifeStore['apply']>[1],
  readSettings: () => LifeSettings,
): void {
  const texts: string[] = []
  if ('text' in command) texts.push(command.text)
  const moodLabel = 'moodLabel' in command ? command.moodLabel : undefined
  if (moodLabel !== undefined) texts.push(moodLabel)
  if (command.kind === 'schedule') texts.push(command.note, ...(command.blocks ?? []).map(block => block.text))
  if (command.kind === 'dayplan') {
    texts.push(
      command.title,
      command.mood,
      command.dayType ?? '',
      command.hint ?? '',
      ...command.items.flatMap(item => [item.activity, item.location, item.detail, item.with]),
    )
  }
  checkNoCredentialRetention(texts)
  if (!source.human) {
    if (String(source.sessionId) === 'owner-ui' || String(source.sessionId) === 'companion-role') throw new Error('companion: reserved owner source')
    if (command.kind === 'settings') throw new Error('companion: settings belong to the human owner')
    const flags: Partial<Record<LifeCommand['kind'], keyof LifeSettings>> = {
      diary: 'diaryEnabled',
      'diary-edit': 'diaryEnabled',
      review: 'reviewEnabled',
      promise: 'promiseEnabled',
      'promise-status': 'promiseEnabled',
      'promise-remove': 'promiseEnabled',
      schedule: 'scheduleEnabled',
      dayplan: 'dayplanEnabled',
    }
    const flag = flags[command.kind]
    if (flag !== undefined && readSettings()[flag] === false) throw new Error(`companion: ${flag} is disabled`)
  }
}

/** 持锁读取最新 `persona.json`、执行原位变更、校验快照预算并原子写回。
 * @param input - 文件路径、变更回调、校验回调、提交后同步回调与取消信号。
 * @returns 变更回调返回值的深拷贝结果。
 */
export function mutatePersonaFile<T>(input: {
  readonly path: string
  readonly change: (next: PersonaRecord) => T
  readonly validateNext: (next: PersonaRecord) => void
  readonly onCommitted: (next: PersonaRecord) => void
  readonly signal?: AbortSignal | undefined
  readonly skipWriteIfUnchanged?: boolean
}): Promise<T> {
  const { path, change, validateNext, onCommitted, signal, skipWriteIfUnchanged } = input
  return withCompanionFileLock(path, async () => {
    const doc = await readPersonaDocument(path)
    signal?.throwIfAborted()
    if (doc === undefined) throw new Error('companion: persona file disappeared')
    const next = doc.persona
    const before = skipWriteIfUnchanged ? structuredClone(next) : undefined
    const result = change(next)
    if (skipWriteIfUnchanged && before !== undefined && isDeepStrictEqual(before, next)) {
      onCommitted(next)
      return structuredClone(result)
    }
    validateNext(next)
    signal?.throwIfAborted()
    await writePersona(path, next, doc.learningHighlights)
    onCommitted(next)
    return structuredClone(result)
  }, lockOption(signal))
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** 校验根会话短时表达姿态字段长度、控制字符、数量与域字节上限。
 * @param session - 目标根会话标识。
 * @param posture - 待设置的表达姿态。
 * @param maxSnapshotBytes - 状态域 UTF-8 字节上限。
 */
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

/** 向人设记录追加一条模拟成长并在超限时按权重与置顶规则裁剪。
 * @param next - 待原位更新的人设记录。
 * @param input - 调用方提交的成长条目输入。
 * @param maxGrowth - 成长条目数量上限。
 * @param distinct - 是否按规范化文本去重并跳过重复项。
 * @returns 新条目 ID、是否保留、被逐出条目列表及本次时间戳修订。
 */
export function appendGrowthTrait(
  next: PersonaRecord,
  input: GrowthInput,
  maxGrowth: number,
  distinct: boolean,
): {
  id: GrowthId
  retained: boolean
  evicted: GrowthId[]
  revision: number
} {
  if (!next.growthEnabled) throw new Error('companion: growth is disabled by the user')
  if (input.parentId !== undefined && !next.growth.some(entry => entry.id === input.parentId)) {
    throw new Error('companion: unknown growth parentId')
  }
  const evidenceMemoryIds = sanitizeEvidenceMemoryIds(input.evidenceMemoryIds)
  const now = Date.now(), id = randomUUID() as GrowthId
  const item: GrowthTrait = {
    id,
    text: input.text.trim(),
    source: input.source,
    weight: input.weight ?? 1,
    pinned: input.pinned ?? false,
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
    ...(input.layer === undefined ? {} : { layer: input.layer }),
    ...(input.stream === undefined ? {} : { stream: input.stream }),
    ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
    ...(evidenceMemoryIds === undefined ? {} : { evidenceMemoryIds, evidenceStatus: 'grounded' as const }),
  }
  if (distinct && next.growth.some(entry => growthCandidateKey(entry.text) === growthCandidateKey(item.text))) {
    return { id, retained: false, evicted: [], revision: now }
  }
  const all = [...next.growth, item]
  next.growth = pruneGrowth(all, maxGrowth, now)
  const retained = new Set(next.growth.map(entry => entry.id))
  return { id, retained: retained.has(id), evicted: all.filter(entry => !retained.has(entry.id)).map(entry => entry.id), revision: now }
}

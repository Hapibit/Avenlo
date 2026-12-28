/**
 * 跨端成长演化的只读素材采集、提示词构造、QQ 主人私聊轮数统计与候选解析辅助：
 * - 严格执行 `im_identities.is_owner = 1` 的 QQ 主人身份墙与无痕会话隔离；
 * - 保留活跃全局主人记忆（含 `qq-owner:*`）的真实 `memoryId` 供 `evidenceMemoryIds` 溯源核验。
 */
import type { StatementSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { loadCoreTombstoneMatcher, type CoreTombstoneMatcher } from './core-tombstone-matcher.ts'
import {
  formatClockHm,
  hasVerifiedQqOwner,
  inspectCoreTables,
  sanitizeCrossSurfaceSnippet,
} from './cross-surface-sanitize.ts'
import { clipBoundedText } from './generation-silent-helpers.ts'
import { checkGrowthRetention, checkNoCredentialRetention, growthCandidate } from './growth-retention.ts'
import { builtinLifeSource } from './life.ts'
import { isValidGrowthLayer, isValidGrowthStream, sanitizeEvidenceMemoryIds } from './persona-tree.ts'
import { inspectCompanionSession } from './session-evidence.ts'
import { isPersonalHistoryIsolatedLens, isRecord, isSafeRoleText, listLiveRootAgents, pickDefined, readMemorySessionLens } from './shared.ts'
import type { CompanionStore } from './store.ts'
import type { GrowthNodeLayer, GrowthStreamKind } from './types.ts'

const GROWTH_CORE_TABLES = [
  'im_identities',
  'qq_chat_messages',
  'memories',
  'memory_cues',
  'memory_tombstones',
  'companion_diary',
] as const

const MAX_QQ_TURNS = 24
const MAX_VOICE_CUES = 12
const MAX_DIARY_DIGESTS = 4
const MAX_MEMORIES_TOTAL = 24
const MAX_MEMORIES_PER_SURFACE = 12
const MAX_DESKTOP_TURNS = 16
const MAX_TRAITS_PER_EVOLUTION = 3
export const MAX_CROSS_SURFACE_ITEM_CHARS = 140
const VOICE_CUE_SESSION_PREFIX = 'avenlo-pet:voice:'
const SKYDIVE_SESSION_PREFIX = 'avenlo-skydive-'

export interface CrossSurfaceMemoryEvidence {
  readonly id: string
  readonly text: string
  readonly isQq: boolean
  readonly category: string
}

export interface DesktopSessionSnippetBucket {
  readonly lines: string[]
  lastAt: number
}

export interface CrossSurfaceGrowthMaterial {
  readonly qqMessages: readonly string[]
  readonly voiceCues: readonly string[]
  readonly diaryDigests: readonly string[]
  readonly memories: readonly CrossSurfaceMemoryEvidence[]
  readonly desktopSnippets: readonly string[]
  readonly allowedMemoryIds: ReadonlySet<string>
  readonly sourceLabel: string
  readonly surfaceDesc: string
  readonly latestQqMessageId: number | undefined
}

export interface ParsedGrowthProposal {
  readonly text: string
  readonly layer: GrowthNodeLayer
  readonly stream: GrowthStreamKind
  readonly weight: number
  readonly evidenceMemoryIds?: readonly string[]
}

export function extractSessionBlockText(content: readonly { readonly type: string; readonly text?: unknown }[]): string {
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      parts.push(block.text.trim())
    }
  }
  return parts.join(' ').trim()
}

function isTimestampPassed(value: unknown, nowMs: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value <= nowMs
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed <= nowMs
  }
  return false
}

function isTimestampInFuture(value: unknown, nowMs: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value > nowMs
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > nowMs
  }
  return false
}

/** 在当前事务中统计自 `lastCountedId` 以来新增的已验证 QQ 主人私聊入站消息数及最新 ID。 */
export function countNewQqOwnerInboundInTx(
  prepare: (sql: string) => StatementSync,
  lastCountedId: number,
): { readonly count: number; readonly maxId: number | undefined } {
  const tables = inspectCoreTables(prepare, GROWTH_CORE_TABLES)
  if (!hasVerifiedQqOwner(prepare, tables)) return { count: 0, maxId: undefined }
  const row = prepare(
    'SELECT COUNT(1) AS cnt, MAX(id) AS max_id FROM qq_chat_messages '
    + "WHERE scope_key = 'owner_main' AND direction = 'in' AND LENGTH(TRIM(text)) > 0 AND id > ?",
  ).get(lastCountedId) as { cnt?: unknown; max_id?: unknown } | undefined
  const count = typeof row?.cnt === 'number' && Number.isFinite(row.cnt) && row.cnt > 0 ? Math.trunc(row.cnt) : 0
  const maxId = typeof row?.max_id === 'number' && Number.isSafeInteger(row.max_id) && row.max_id > 0
    ? row.max_id
    : undefined
  return { count, maxId }
}

function readVerifiedQqMessages(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  tombstones: CoreTombstoneMatcher,
): { readonly messages: readonly string[]; readonly latestQqMessageId: number | undefined } {
  if (!hasVerifiedQqOwner(prepare, tables)) return { messages: [], latestQqMessageId: undefined }
  const maxRow = prepare(
    "SELECT MAX(id) AS max_id FROM qq_chat_messages WHERE scope_key = 'owner_main' AND direction = 'in'",
  ).get() as { max_id?: unknown } | undefined
  const latestQqMessageId = typeof maxRow?.max_id === 'number' && Number.isSafeInteger(maxRow.max_id) && maxRow.max_id > 0
    ? maxRow.max_id
    : undefined
  const rows = prepare(
    "SELECT direction, text, created_at FROM qq_chat_messages WHERE scope_key = 'owner_main' ORDER BY created_at DESC, id DESC LIMIT 36",
  ).all()
  const desc: string[] = []
  for (const row of rows) {
    if (desc.length >= MAX_QQ_TURNS || !isRecord(row)) continue
    const direction = row['direction']
    if (direction !== 'in' && direction !== 'out') continue
    const createdAt = row['created_at']
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) continue
    if (tombstones.matches(row['text'])) continue
    const speaker = direction === 'in' ? '主人' : '我'
    const prefix = `${formatClockHm(createdAt)} ${speaker}: `
    const maxLen = Math.max(1, MAX_CROSS_SURFACE_ITEM_CHARS - Array.from(prefix).length)
    const clean = sanitizeCrossSurfaceSnippet(row['text'], maxLen, direction === 'in')
    if (clean === undefined || tombstones.matches(clean)) continue
    desc.push(`${prefix}${clean}`)
  }
  return { messages: desc.reverse(), latestQqMessageId }
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function isAllowedVoiceCueSession(ctx: Context, rawSessionId: string): boolean {
  const trimmed = rawSessionId.trim()
  if (!trimmed.startsWith(VOICE_CUE_SESSION_PREFIX)) return false
  const origin = trimmed.slice(VOICE_CUE_SESSION_PREFIX.length).trim()
  if (origin.startsWith(SKYDIVE_SESSION_PREFIX)) return false
  return origin.length === 0 || !isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, origin))
}

function readVerifiedVoiceCues(
  ctx: Context,
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  tombstones: CoreTombstoneMatcher,
  logDebug: (msg: string, err: unknown) => void,
): readonly string[] {
  if (!tables.has('memory_cues')) return []
  const rows = prepare(
    "SELECT session_id, created_at, payload_json FROM memory_cues WHERE session_id LIKE 'avenlo-pet:voice:%' ORDER BY created_at DESC LIMIT 24",
  ).all()
  const desc: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (desc.length >= MAX_VOICE_CUES || !isRecord(row)) continue
    if (typeof row['payload_json'] !== 'string' || row['payload_json'].trim().length === 0) continue
    let payload: unknown
    try {
      payload = JSON.parse(row['payload_json'])
    } catch (error: unknown) {
      logDebug('companion: cross-surface growth skipped malformed voice cue JSON: %s', error)
      continue
    }
    if (!isRecord(payload)) continue
    if (payload['sharing'] === 'session' || payload['scopeKind'] === 'session' || payload['shared'] === false) continue
    const rawSessionId = typeof row['session_id'] === 'string' ? row['session_id'] : ''
    const payloadSessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : ''
    if (!isAllowedVoiceCueSession(ctx, rawSessionId)) continue
    if (payloadSessionId.length > 0 && !isAllowedVoiceCueSession(ctx, payloadSessionId)) continue
    const createdAtMs = parseTimestampMs(row['created_at']) ?? parseTimestampMs(payload['at'])
    if (createdAtMs === undefined) continue
    if (tombstones.matches(payload['snippet'])) continue
    const prefix = `${formatClockHm(createdAtMs)} 语音: `
    const maxLen = Math.max(1, MAX_CROSS_SURFACE_ITEM_CHARS - Array.from(prefix).length)
    const clean = sanitizeCrossSurfaceSnippet(payload['snippet'], maxLen, true)
    if (clean === undefined || tombstones.matches(clean)) continue
    const dedupKey = clean.normalize('NFKC').toLowerCase()
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    desc.push(`${prefix}${clean}`)
  }
  return desc.reverse()
}

function readSettledDiaryDigests(
  ctx: Context,
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  tombstones: CoreTombstoneMatcher,
  logDebug: (msg: string, err: unknown) => void,
): readonly string[] {
  if (!tables.has('companion_diary')) return []
  const rows = prepare(
    'SELECT date, payload_json FROM companion_diary ORDER BY date DESC, created_at DESC, rowid DESC LIMIT 24',
  ).all()
  const desc: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (desc.length >= MAX_DIARY_DIGESTS || !isRecord(row)) continue
    if (typeof row['payload_json'] !== 'string' || row['payload_json'].trim().length === 0) continue
    let payload: unknown
    try {
      payload = JSON.parse(row['payload_json'])
    } catch (error: unknown) {
      logDebug('companion: cross-surface growth skipped malformed diary JSON: %s', error)
      continue
    }
    if (!isRecord(payload)) continue
    const source = typeof payload['source'] === 'string' ? payload['source'].trim() : ''
    if (source === builtinLifeSource) continue
    const visibility = payload['visibility']
    if (
      source.length > 0
      && source !== 'owner-ui'
      && source !== 'companion-role'
      && visibility !== 'companion-role'
      && isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, source))
    ) {
      continue
    }
    const rawText = payload['text']
    if (typeof rawText !== 'string' || rawText.trim().length === 0) continue
    if (tombstones.matches(rawText)) continue
    const rawMood = typeof payload['moodLabel'] === 'string' ? payload['moodLabel'].trim() : ''
    if (rawMood.length > 0 && tombstones.matches(rawMood)) continue
    const cleanMood = rawMood.length > 0 ? sanitizeCrossSurfaceSnippet(rawMood, 24, false) : undefined
    const dateValue = typeof payload['date'] === 'string' && payload['date'].trim().length > 0
      ? payload['date'].trim()
      : (typeof row['date'] === 'string' && row['date'].trim().length > 0 ? row['date'].trim() : '近期')
    const prefix = cleanMood !== undefined ? `${dateValue}（${cleanMood}）: ` : `${dateValue}: `
    const maxLen = Math.max(1, MAX_CROSS_SURFACE_ITEM_CHARS - Array.from(prefix).length)
    const clean = sanitizeCrossSurfaceSnippet(rawText, maxLen, false)
    if (clean === undefined || tombstones.matches(clean)) continue
    const dedupKey = clean.normalize('NFKC').toLowerCase()
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    desc.push(`${prefix}${clean}`)
  }
  return desc.reverse()
}

function readGlobalActiveMemories(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  nowMs: number,
  logDebug: (msg: string, err: unknown) => void,
): readonly CrossSurfaceMemoryEvidence[] {
  if (!tables.has('memories')) return []
  const rows = prepare(
    `SELECT id, category, text, valid_from, valid_to, updated_at, payload_json
     FROM memories
     WHERE status = 'active' AND scope_kind = 'global' AND category != 'ai_background'
     ORDER BY updated_at DESC
     LIMIT 80`,
  ).all()
  const qqItems: CrossSurfaceMemoryEvidence[] = []
  const desktopItems: CrossSurfaceMemoryEvidence[] = []
  const seenIds = new Set<string>()
  for (const row of rows) {
    if (!isRecord(row) || typeof row['id'] !== 'string') continue
    const id = row['id'].trim()
    if (id.length === 0 || seenIds.has(id)) continue
    if (isTimestampInFuture(row['valid_from'], nowMs) || isTimestampPassed(row['valid_to'], nowMs)) continue
    let isQq = id.startsWith('qq-owner:')
    let textCandidate: unknown = row['text']
    if (typeof row['payload_json'] === 'string' && row['payload_json'].trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(row['payload_json'])
        if (isRecord(parsed)) {
          if (parsed['category'] === 'ai_background') continue
          const src = parsed['source']
          if (isRecord(src) && src['nature'] === 'fictional') continue
          if (isTimestampPassed(parsed['expiresAt'], nowMs)) continue
          if (isTimestampInFuture(parsed['validFrom'], nowMs) || isTimestampPassed(parsed['validTo'], nowMs)) continue
          const tags = parsed['tags']
          if (Array.isArray(tags) && tags.includes('qq_owner_dm')) isQq = true
          if (typeof textCandidate !== 'string' || textCandidate.trim().length === 0) textCandidate = parsed['text']
        }
      } catch (error: unknown) {
        logDebug('companion: cross-surface growth skipped malformed memory payload: %s', error)
        continue
      }
    }
    const clean = sanitizeCrossSurfaceSnippet(textCandidate, MAX_CROSS_SURFACE_ITEM_CHARS, false)
    if (clean === undefined) continue
    seenIds.add(id)
    const category = typeof row['category'] === 'string' && row['category'].trim().length > 0 ? row['category'].trim() : 'user_fact'
    const item: CrossSurfaceMemoryEvidence = { id, text: clean, isQq, category }
    if (isQq) qqItems.push(item)
    else desktopItems.push(item)
  }
  const picked: CrossSurfaceMemoryEvidence[] = []
  const qqPrimary = qqItems.slice(0, MAX_MEMORIES_PER_SURFACE)
  const desktopPrimary = desktopItems.slice(0, MAX_MEMORIES_PER_SURFACE)
  picked.push(...qqPrimary, ...desktopPrimary)
  if (picked.length < MAX_MEMORIES_TOTAL) {
    const overflow = [...qqItems.slice(qqPrimary.length), ...desktopItems.slice(desktopPrimary.length)]
    for (const extra of overflow) {
      if (picked.length >= MAX_MEMORIES_TOTAL) break
      picked.push(extra)
    }
  }
  return picked
}

const AUXILIARY_CONTEXT_FORMS: ReadonlySet<string> = new Set([
  'instructions',
  'catalog',
  'snapshot',
  'notice',
  'relay',
  'recall',
])

/** 判断会话 `user/message` 来源是否属于真实电脑桌面人类输入（排除 Skydive 续步与 QQ 桥接消息）。 */
export function isGenuineDesktopHumanUserSource(source: { readonly kind: string }): boolean {
  if (source.kind !== 'user') return false
  if ('skydiveContinuation' in source && source.skydiveContinuation === true) return false
  if ('origin' in source && source.origin === 'avenlo-qq-owner') return false
  return true
}

/** 判断会话 `user/message` 来源是否为同一轮内附加的只读上下文注入（不应打断当前人类轮归属）。 */
export function isAuxiliaryContextUserSource(source: { readonly kind: string }): boolean {
  if (source.kind === 'runtime-context') return true
  if (source.kind === 'user') return false
  return 'form' in source && typeof source.form === 'string' && AUXILIARY_CONTEXT_FORMS.has(source.form)
}

export function extractSnippetsFromEvents(events: readonly SessionEvent[]): readonly string[] {
  const lines: string[] = []
  let inHumanTurn = false
  for (const ev of events) {
    if (ev.type === 'turn/start' || ev.type === 'turn/end') {
      inHumanTurn = false
      continue
    }
    if (ev.type === 'user/message') {
      if (isGenuineDesktopHumanUserSource(ev.data.source)) {
        inHumanTurn = true
        const clean = sanitizeCrossSurfaceSnippet(
          extractSessionBlockText(ev.data.content),
          MAX_CROSS_SURFACE_ITEM_CHARS - 6,
          true,
        )
        if (clean !== undefined) lines.push(`主人: ${clean}`)
      } else if (!isAuxiliaryContextUserSource(ev.data.source)) {
        inHumanTurn = false
      }
      continue
    }
    if (ev.type === 'assistant/message') {
      if (!inHumanTurn) continue
      const clean = sanitizeCrossSurfaceSnippet(
        extractSessionBlockText(ev.data.message.content),
        MAX_CROSS_SURFACE_ITEM_CHARS - 4,
        false,
      )
      if (clean !== undefined) lines.push(`我: ${clean}`)
    }
  }
  return lines.slice(-8)
}

async function readLiveDesktopRootSnippets(
  ctx: Context,
  recentBuckets: ReadonlyMap<string, DesktopSessionSnippetBucket>,
  tombstones: CoreTombstoneMatcher,
  signal: AbortSignal,
): Promise<readonly string[]> {
  const liveRoots = listLiveRootAgents(ctx).filter(
    root => !isPersonalHistoryIsolatedLens(readMemorySessionLens(ctx, root.session.id)),
  )
  if (liveRoots.length === 0) return []
  const ranked = liveRoots
    .map(root => ({
      root,
      lastTime: recentBuckets.get(root.session.id)?.lastAt ?? root.session.header.createdAt,
    }))
    .sort((a, b) => b.lastTime - a.lastTime)
    .slice(0, 4)

  const snippets: string[] = []
  const hasSessionQuery = ctx.get('sessionQuery') !== undefined
  for (const { root } of ranked) {
    if (snippets.length >= MAX_DESKTOP_TURNS) break
    signal.throwIfAborted()
    let lines: readonly string[] = recentBuckets.get(root.session.id)?.lines ?? []
    if (lines.length === 0 && hasSessionQuery) {
      try {
        lines = await inspectCompanionSession(root, signal, events => extractSnippetsFromEvents(events))
      } catch (error: unknown) {
        signal.throwIfAborted()
        ctx.logger.debug('companion: desktop session snippet query skipped for %s: %s', root.session.id, error)
      }
    }
    for (const line of lines.slice(-8)) {
      if (snippets.length >= MAX_DESKTOP_TURNS) break
      if (tombstones.matches(line)) continue
      snippets.push(line)
    }
  }
  return snippets
}

/** 只读采集 QQ 主人私聊、全局活跃主人记忆与非隔离活体桌面根会话的跨端成长素材。 */
export async function collectCrossSurfaceGrowthMaterial(
  ctx: Context,
  store: CompanionStore,
  recentBuckets: ReadonlyMap<string, DesktopSessionSnippetBucket>,
  signal: AbortSignal,
  nowMs: number,
): Promise<CrossSurfaceGrowthMaterial> {
  const logDebug = (msg: string, err: unknown): void => { ctx.logger.debug(msg, err) }
  const emptyDbData: {
    readonly qqMessages: readonly string[]
    readonly voiceCues: readonly string[]
    readonly diaryDigests: readonly string[]
    readonly latestQqMessageId: number | undefined
    readonly memories: readonly CrossSurfaceMemoryEvidence[]
    readonly tombstones: CoreTombstoneMatcher
  } = {
    qqMessages: [],
    voiceCues: [],
    diaryDigests: [],
    latestQqMessageId: undefined,
    memories: [],
    tombstones: { matches: () => false },
  }
  const dbData = store.coreDb().withRead((_db, prepare) => {
    const tables = inspectCoreTables(prepare, GROWTH_CORE_TABLES)
    const tombstones = loadCoreTombstoneMatcher(prepare, tables, logDebug)
    const qq = readVerifiedQqMessages(prepare, tables, tombstones)
    const voiceCues = readVerifiedVoiceCues(ctx, prepare, tables, tombstones, logDebug)
    const diaryDigests = readSettledDiaryDigests(ctx, prepare, tables, tombstones, logDebug)
    const memories = readGlobalActiveMemories(prepare, tables, nowMs, logDebug)
    return {
      qqMessages: qq.messages,
      voiceCues,
      diaryDigests,
      latestQqMessageId: qq.latestQqMessageId,
      memories,
      tombstones,
    }
  }, emptyDbData)

  const desktopSnippets = await readLiveDesktopRootSnippets(ctx, recentBuckets, dbData.tombstones, signal)
  const allowedMemoryIds = new Set(dbData.memories.map(item => item.id))
  const hasQq = dbData.qqMessages.length > 0 || dbData.memories.some(item => item.isQq)
  const hasDesktop = desktopSnippets.length > 0 || dbData.memories.some(item => !item.isQq)
  const hasVoice = dbData.voiceCues.length > 0
  const hasDiary = dbData.diaryDigests.length > 0
  const surfaceParts: string[] = []
  if (hasQq) surfaceParts.push('QQ')
  if (hasDesktop) surfaceParts.push('电脑')
  if (hasVoice) surfaceParts.push('语音')
  if (hasDiary) surfaceParts.push('日记')
  const surfaceDesc = !hasVoice && !hasDiary
    ? (hasQq && hasDesktop ? 'QQ + 电脑' : hasQq ? 'QQ 主人私聊' : '电脑全局相处')
    : surfaceParts.join(' + ')
  const sourceLabel = !hasVoice && !hasDiary
    ? (hasQq && hasDesktop
      ? '跨端相处演化（QQ + 电脑）'
      : hasQq
        ? '跨端相处演化（QQ 主人私聊）'
        : '跨端相处演化（电脑全局相处）')
    : `跨端相处演化（${surfaceDesc}）`
  return {
    qqMessages: dbData.qqMessages,
    voiceCues: dbData.voiceCues,
    diaryDigests: dbData.diaryDigests,
    memories: dbData.memories,
    desktopSnippets,
    allowedMemoryIds,
    sourceLabel,
    surfaceDesc,
    latestQqMessageId: dbData.latestQqMessageId,
  }
}

const OVERLAP_STOP_BIGRAMS: ReadonlySet<string> = new Set([
  '周末', '晚上', '早上', '中午', '下午', '今天', '明天', '昨天', '每天', '平时', '日常',
  '用户', '主人', '搭子', '自己', '我们', '你们', '他们', '习惯', '喜欢', '偏好', '代码',
  '电脑', '聊天', '对话', '说话', '回应', '交流', '表达', '节奏', '方式', '时候', '时间',
  '可以', '比较', '经常', '一般', '一直', '开始', '觉得', '感觉', '什么', '怎么', '这个',
  '那个', '一点', '一些', '工作', '学习', '问题', '事情', '东西', '方面', '状态', '情绪',
  '心情', '记忆', '提醒', '一起', '进行', '需要', '容易', '自然', '保持', '避免', '注意',
])

function tokenizeOverlap(text: string): Set<string> {
  const norm = text.normalize('NFKC').toLowerCase()
  const tokens = new Set<string>()
  for (const ascii of norm.split(/[^a-z0-9_]+/u)) {
    if (ascii.length >= 3) tokens.add(ascii)
  }
  const hanRuns = norm.match(/[\u4e00-\u9fff]{2,}/gu) ?? []
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2)
      if (!OVERLAP_STOP_BIGRAMS.has(bigram)) tokens.add(bigram)
    }
  }
  return tokens
}

function inferSupportingMemoryIds(
  traitText: string,
  memories: readonly CrossSurfaceMemoryEvidence[],
): readonly string[] {
  if (memories.length === 0) return []
  const traitTokens = tokenizeOverlap(traitText)
  if (traitTokens.size < 3) return []
  const scored: { readonly id: string; readonly hits: number }[] = []
  for (const mem of memories) {
    const memTokens = tokenizeOverlap(mem.text)
    let hits = 0
    for (const token of traitTokens) {
      if (memTokens.has(token)) hits += 1
    }
    if (hits >= 3) scored.push({ id: mem.id, hits })
  }
  scored.sort((a, b) => b.hits - a.hits)
  return scored.slice(0, 2).map(entry => entry.id)
}

/** 构造跨端成长演化结构化提示词。 */
export function buildCrossSurfaceGrowthPrompt(
  store: CompanionStore,
  material: CrossSurfaceGrowthMaterial,
): string {
  const persona = store.persona()
  const existing = persona.growth.map(item => clipBoundedText(item.text, 90)).filter(Boolean)
  const memoryLines = material.memories.map(item => (
    `- [memory_id=${item.id}] (${item.isQq ? 'QQ主人记忆' : '电脑全局记忆'}) ${item.text}`
  ))
  return [
    `你是用户的 AI 搭子「${persona.name}」，基础人设：${clipBoundedText(persona.description, 420)}`,
    persona.style.custom.trim().length > 0 ? `表达风格约定：${clipBoundedText(persona.style.custom, 180)}` : '',
    existing.length > 0 ? `当前已有成长特征（请勿生成同义重复条目）：\n- ${existing.join('\n- ')}` : '当前尚无任何成长特征。',
    material.qqMessages.length > 0 ? `近期 QQ 与主人私聊互动（真实发生）：\n- ${material.qqMessages.join('\n- ')}` : '',
    material.voiceCues.length > 0 ? `近期实时语音通话互动摘录（真实发生）：\n- ${material.voiceCues.join('\n- ')}` : '',
    memoryLines.length > 0
      ? `主人跨端全局活跃记忆（每条附带真实 memory_id，若某条成长特征源于下列记忆，必须在 evidenceMemoryIds 中填写对应的精确 memory_id）：\n${memoryLines.join('\n')}`
      : '',
    material.desktopSnippets.length > 0 ? `近期电脑桌面会话互动摘录：\n- ${material.desktopSnippets.join('\n- ')}` : '',
    material.diaryDigests.length > 0
      ? `近期搭子晚间日记感悟（角色视角参考，严禁把模拟行程写成真实用户事实）：\n- ${material.diaryDigests.join('\n- ')}`
      : '',
    '任务：基于上方跨端真实相处线索，提炼最多 3 条「搭子自身的模拟成长特征或相处规律」。',
    '严格边界：',
    '1. 只描述搭子自身的表达习惯、回应节奏、协作方式或相处默契（3–90字），严禁写成“主人/用户喜欢/偏好/住在/生病...”等客观用户事实；',
    '2. 严禁复制凭据、密钥、隐私或编造未发生的共同经历，不得与基础人设冲突；',
    '3. 准确区分 `stream`：长期稳定的表达习惯、协作节奏与做事规则用 `"trait"`（常驻全局人设成长）；阶段性或情境化的相处感悟/主观印象才用 `"subjective_insight"`（表达层最多展示 3 条）；',
    '4. 若依据来自上方带 memory_id 的记忆，请务必在 evidenceMemoryIds 中填入精确 memory_id（严禁捏造不存在的 ID）；',
    '5. 若素材中没有值得沉淀的新变化或已有同义特征，请返回空数组 "traits": [] 并如实说明原因。',
    '请只输出一个合法 JSON 对象，不要包含 markdown 代码块或额外解释：',
    '{"traits":[{"text":"搭子自身的表达或相处规律(3-90字)","layer":"trait","stream":"trait 或 subjective_insight（稳定习惯填 trait，情境化印象填 subjective_insight）","evidenceMemoryIds":["memory_id"],"weight":1}],"summary":"一句话说明本次跨端演化结果(<=80字)"}',
  ].filter(Boolean).join('\n\n')
}

/** 校验并规范化模型输出的成长候选列表与真实 `evidenceMemoryIds` 溯源绑定。 */
export function parseCrossSurfaceProposals(
  parsed: Record<string, unknown>,
  material: CrossSurfaceGrowthMaterial,
): {
  readonly proposals: readonly ParsedGrowthProposal[]
  readonly modelSummary: string | undefined
  readonly filteredCount: number
  readonly filteredReasons: readonly string[]
} {
  const rawTraits = Array.isArray(parsed['traits']) ? parsed['traits'] : []
  const proposals: ParsedGrowthProposal[] = []
  let filteredCount = 0
  const filteredReasons: string[] = []
  for (const entry of rawTraits) {
    if (proposals.length >= MAX_TRAITS_PER_EVOLUTION) break
    let rawText: unknown
    let rawLayer: unknown
    let rawStream: unknown
    let rawWeight: unknown
    let rawEvidence: unknown
    if (typeof entry === 'string') {
      rawText = entry
    } else if (isRecord(entry)) {
      rawText = entry['text']
      rawLayer = entry['layer']
      rawStream = entry['stream']
      rawWeight = entry['weight']
      rawEvidence = entry['evidenceMemoryIds']
    } else {
      filteredCount += 1
      filteredReasons.push('候选条目格式无效')
      continue
    }
    if (typeof rawText !== 'string') {
      filteredCount += 1
      filteredReasons.push('候选文本缺失')
      continue
    }
    let cleanText: string
    try {
      cleanText = growthCandidate(rawText)
      checkGrowthRetention([cleanText], cleanText)
    } catch (error: unknown) {
      if (!(error instanceof Error)) throw error
      filteredCount += 1
      filteredReasons.push(error.message.replace(/^companion:\s*/u, '').trim())
      continue
    }
    const layer: GrowthNodeLayer = isValidGrowthLayer(rawLayer) ? rawLayer : 'trait'
    const stream: GrowthStreamKind = isValidGrowthStream(rawStream) ? rawStream : 'trait'
    const weight = typeof rawWeight === 'number' && Number.isFinite(rawWeight)
      ? Math.max(0.5, Math.min(3, Math.round(rawWeight * 10) / 10))
      : 1
    const citedIds = Array.isArray(rawEvidence)
      ? rawEvidence
        .filter((id): id is string => typeof id === 'string' && material.allowedMemoryIds.has(id.trim()))
        .map(id => id.trim())
      : []
    const resolvedIds = citedIds.length > 0 ? citedIds : inferSupportingMemoryIds(cleanText, material.memories)
    let evidenceMemoryIds: readonly string[] | undefined
    if (resolvedIds.length > 0) {
      try {
        evidenceMemoryIds = sanitizeEvidenceMemoryIds(resolvedIds)
      } catch (error: unknown) {
        if (!(error instanceof Error)) throw error
        evidenceMemoryIds = undefined
      }
    }
    proposals.push({
      text: cleanText,
      layer,
      stream,
      weight,
      ...pickDefined({ evidenceMemoryIds }),
    })
  }
  const rawSummary = typeof parsed['summary'] === 'string' ? clipBoundedText(parsed['summary'], 140) : ''
  let modelSummary: string | undefined
  if (rawSummary.length > 0 && isSafeRoleText([rawSummary])) {
    try {
      checkNoCredentialRetention([rawSummary])
      modelSummary = rawSummary
    } catch (error: unknown) {
      if (!(error instanceof Error)) throw error
      modelSummary = undefined
    }
  }
  return { proposals, modelSummary, filteredCount, filteredReasons }
}

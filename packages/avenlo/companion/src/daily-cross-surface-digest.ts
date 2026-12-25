/**
 * 晚间日记与日复盘的跨面真实互动只读摘录（Honeycomb 桌面会话 + QQ 主人私聊）：
 * - 零跨包依赖，直接通过宿主共享 `avenloCoreDb` 只读探测表存在性并按当日自然日边界检索；
 * - 严格执行 QQ 主人身份墙（仅 `im_identities.is_owner = 1` 且 `scope_key = 'owner_main'`）、
 *   密钥/敏感词/仅本会话隔离与码点安全裁剪；
 * - 表缺失或服务未挂载时安全降级为空摘要，不抛错、不触盘建表。
 */
import type { StatementSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { loadCoreTombstoneMatcher, type CoreTombstoneMatcher } from './core-tombstone-matcher.ts'
import {
  formatClockHm,
  hasVerifiedQqOwner,
  inspectCoreTables,
  sanitizeCrossSurfaceSnippet,
} from './cross-surface-sanitize.ts'
import {
  readCoreDbReadOnlyPort,
  type AvenloCoreDbReadOnlyPort,
  type OptionalServiceReader,
} from './service-contracts.ts'
import { isRecord, readMemorySessionLens } from './shared.ts'

/** 当日跨面真实互动脱敏摘要。 */
export interface DailyCrossSurfaceDigest {
  readonly honeycomb: readonly string[]
  readonly qqOwner: readonly string[]
  readonly sharedVideos: readonly string[]
  readonly simulatedSurfVideos?: readonly string[]
  readonly settledPromises: readonly string[]
}

interface LocalDayBounds {
  readonly dayStartMs: number
  readonly dayEndMs: number
}

const EMPTY_DIGEST: DailyCrossSurfaceDigest = {
  honeycomb: [],
  qqOwner: [],
  sharedVideos: [],
  simulatedSurfVideos: [],
  settledPromises: [],
}
const TARGET_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u

const HONEYCOMB_MAX_ITEMS = 10
const HONEYCOMB_NOTES_CAP = 4
const HONEYCOMB_CUES_CAP = 3
const HONEYCOMB_MEMORIES_CAP = 3
const HONEYCOMB_MAX_CHARS = 140
const HONEYCOMB_QUERY_LIMIT = 40
const QQ_OWNER_MAX_ITEMS = 12
const QQ_OWNER_MAX_CHARS = 120
const QQ_OWNER_QUERY_LIMIT = 32
const SHARED_VIDEOS_MAX_ITEMS = 5
const SHARED_VIDEOS_MAX_CHARS = 140
const SHARED_VIDEOS_QUERY_LIMIT = 20
const SIMULATED_SURF_MAX_ITEMS = 3
const SIMULATED_SURF_DIGEST_MAX_CHARS = 64
const SETTLED_PROMISES_MAX_ITEMS = 5
const SETTLED_PROMISES_MAX_CHARS = 120
const SETTLED_PROMISES_QUERY_LIMIT = 20

const DIGEST_CORE_TABLES = [
  'memory_recent_notes',
  'memory_cues',
  'memories',
  'qq_chat_messages',
  'im_identities',
  'memory_tombstones',
  'companion_surf_log',
  'commitments',
] as const

function resolveLocalDayBounds(targetDate: string): LocalDayBounds | undefined {
  const match = TARGET_DATE_RE.exec(targetDate.trim())
  if (match === null) return undefined
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return undefined
  const start = new Date(year, month - 1, day, 0, 0, 0, 0)
  if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day) return undefined
  const end = new Date(year, month - 1, day + 1, 0, 0, 0, 0)
  const dayStartMs = start.getTime()
  const dayEndMs = end.getTime()
  if (!Number.isFinite(dayStartMs) || !Number.isFinite(dayEndMs) || dayEndMs <= dayStartMs) return undefined
  return { dayStartMs, dayEndMs }
}

function isTimestampInRange(value: unknown, startMs: number, endMs: number): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && value >= startMs && value < endMs
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed >= startMs && parsed < endMs
  }
  return false
}

function parseJsonRecord(
  raw: unknown,
  logDebug: (message: string, error: unknown) => void,
): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : undefined
  } catch (error: unknown) {
    logDebug('companion: daily cross-surface digest skipped malformed JSON row: %s', error)
    return undefined
  }
}

function extractSourceMeta(payload: Record<string, unknown>): {
  readonly fictional: boolean
  readonly detail: string | undefined
} {
  const source = payload['source']
  if (!isRecord(source)) return { fictional: false, detail: undefined }
  const fictional = source['nature'] === 'fictional'
  const detail = typeof source['detail'] === 'string' && source['detail'].trim().length > 0
    ? source['detail']
    : undefined
  return { fictional, detail }
}

function pushUniqueBounded(items: string[], seen: Set<string>, limit: number, text: string | undefined): void {
  if (text === undefined || items.length >= limit) return
  const dedupKey = text.normalize('NFKC').toLowerCase()
  if (seen.has(dedupKey)) return
  seen.add(dedupKey)
  items.push(text)
}

const VOICE_EPHEMERAL_SESSION_PREFIX = 'avenlo-pet:voice:'
const PET_EPHEMERAL_SESSION_PREFIX = 'avenlo-pet:'
const SKYDIVE_SESSION_PREFIX = 'avenlo-skydive-'

function isCueSessionAllowed(ctx: OptionalServiceReader | undefined, rawSessionId: string): boolean {
  const trimmed = rawSessionId.trim()
  if (trimmed.length === 0) return true
  if (trimmed.startsWith(SKYDIVE_SESSION_PREFIX)) return false
  if (trimmed.startsWith(VOICE_EPHEMERAL_SESSION_PREFIX)) {
    const origin = trimmed.slice(VOICE_EPHEMERAL_SESSION_PREFIX.length).trim()
    if (origin.startsWith(SKYDIVE_SESSION_PREFIX)) return false
    return origin.length === 0 || readMemorySessionLens(ctx, origin) === 'full'
  }
  if (trimmed.startsWith(PET_EPHEMERAL_SESSION_PREFIX)) return true
  return readMemorySessionLens(ctx, trimmed) === 'full'
}

function readHoneycombInteractions(
  ctx: OptionalServiceReader | undefined,
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  bounds: LocalDayBounds,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
  tombstones: CoreTombstoneMatcher,
  logDebug: (message: string, error: unknown) => void,
): readonly string[] {
  const noteItems: string[] = []
  const voiceCueItems: string[] = []
  const otherCueItems: string[] = []
  const memoryItems: string[] = []
  const seen = new Set<string>()
  const { dayStartMs, dayEndMs } = bounds

  if (tables.has('memory_recent_notes')) {
    const rows = prepare(
      "SELECT updated_at, payload_json FROM memory_recent_notes WHERE shared = 1 AND scope_kind = 'global' ORDER BY updated_at DESC LIMIT ?",
    ).all(HONEYCOMB_QUERY_LIMIT)
    for (const row of rows) {
      if (noteItems.length >= HONEYCOMB_NOTES_CAP) break
      const payload = parseJsonRecord(row['payload_json'], logDebug)
      if (payload === undefined) continue
      if (payload['sharing'] === 'session') continue
      if (typeof payload['workspaceId'] === 'string' && payload['workspaceId'].trim().length > 0) continue
      if (!isTimestampInRange(row['updated_at'], dayStartMs, dayEndMs) && !isTimestampInRange(payload['at'], dayStartMs, dayEndMs)) {
        continue
      }
      const sourceMeta = extractSourceMeta(payload)
      if (sourceMeta.fictional) continue
      if (tombstones.matches(payload['text'])) continue
      const clean = sanitizeCrossSurfaceSnippet(payload['text'], HONEYCOMB_MAX_CHARS, {
        isSafeText,
        extraContext: sourceMeta.detail,
      })
      if (clean === undefined || tombstones.matches(clean)) continue
      pushUniqueBounded(noteItems, seen, HONEYCOMB_NOTES_CAP, clean)
    }
  }

  const collectCueRows = (rows: readonly Record<string, unknown>[], forceVoiceBucket: boolean): void => {
    for (const row of rows) {
      if (voiceCueItems.length >= HONEYCOMB_CUES_CAP && (forceVoiceBucket || otherCueItems.length >= HONEYCOMB_CUES_CAP)) break
      const payload = parseJsonRecord(row['payload_json'], logDebug)
      if (payload === undefined) continue
      if (payload['sharing'] === 'session' || payload['scopeKind'] === 'session' || payload['shared'] === false) {
        continue
      }
      const rawSessionId = typeof row['session_id'] === 'string' && row['session_id'].trim().length > 0
        ? row['session_id']
        : (typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '')
      const payloadSessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : ''
      if (!isCueSessionAllowed(ctx, rawSessionId) || (payloadSessionId.length > 0 && !isCueSessionAllowed(ctx, payloadSessionId))) {
        continue
      }
      if (!isTimestampInRange(row['created_at'], dayStartMs, dayEndMs) && !isTimestampInRange(payload['at'], dayStartMs, dayEndMs)) {
        continue
      }
      if (tombstones.matches(payload['snippet'])) continue
      const clean = sanitizeCrossSurfaceSnippet(payload['snippet'], HONEYCOMB_MAX_CHARS, { isSafeText })
      if (clean === undefined || tombstones.matches(clean)) continue
      const isVoice = forceVoiceBucket
        || rawSessionId.trim().startsWith(VOICE_EPHEMERAL_SESSION_PREFIX)
        || payloadSessionId.trim().startsWith(VOICE_EPHEMERAL_SESSION_PREFIX)
      pushUniqueBounded(isVoice ? voiceCueItems : otherCueItems, seen, HONEYCOMB_CUES_CAP, clean)
    }
  }

  if (tables.has('memory_cues')) {
    const voiceRows = prepare(
      "SELECT session_id, created_at, payload_json FROM memory_cues WHERE session_id LIKE 'avenlo-pet:voice:%' ORDER BY created_at DESC LIMIT ?",
    ).all(HONEYCOMB_QUERY_LIMIT) as Record<string, unknown>[]
    collectCueRows(voiceRows, true)
    const generalRows = prepare(
      'SELECT session_id, created_at, payload_json FROM memory_cues ORDER BY created_at DESC LIMIT ?',
    ).all(HONEYCOMB_QUERY_LIMIT) as Record<string, unknown>[]
    collectCueRows(generalRows, false)
  }

  if (tables.has('memories')) {
    const rows = prepare(
      "SELECT text, updated_at, payload_json FROM memories WHERE status = 'active' AND scope_kind = 'global' AND id NOT LIKE 'qq-owner:%' AND category != 'ai_background' ORDER BY updated_at DESC LIMIT ?",
    ).all(HONEYCOMB_QUERY_LIMIT)
    for (const row of rows) {
      if (memoryItems.length >= HONEYCOMB_MEMORIES_CAP) break
      const payload = parseJsonRecord(row['payload_json'], logDebug)
      if (payload === undefined) continue
      const sourceMeta = extractSourceMeta(payload)
      if (sourceMeta.fictional) continue
      const expiresAt = payload['expiresAt']
      if (typeof expiresAt === 'string') {
        const expMs = Date.parse(expiresAt)
        if (Number.isFinite(expMs) && expMs <= dayStartMs) continue
      }
      const rawCreatedAt = payload['createdAt']
      const rawOccurredFrom = payload['occurredFrom']
      const hasCreationAnchor = (typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt))
        || (typeof rawCreatedAt === 'string' && rawCreatedAt.trim().length > 0)
        || (typeof rawOccurredFrom === 'number' && Number.isFinite(rawOccurredFrom))
        || (typeof rawOccurredFrom === 'string' && rawOccurredFrom.trim().length > 0)
      const inDay = isTimestampInRange(rawCreatedAt, dayStartMs, dayEndMs)
        || isTimestampInRange(rawOccurredFrom, dayStartMs, dayEndMs)
        || (!hasCreationAnchor && isTimestampInRange(row['updated_at'], dayStartMs, dayEndMs))
      if (!inDay) continue
      const textCandidate = typeof row['text'] === 'string' && row['text'].trim().length > 0
        ? row['text']
        : payload['text']
      if (tombstones.matches(textCandidate)) continue
      const clean = sanitizeCrossSurfaceSnippet(textCandidate, HONEYCOMB_MAX_CHARS, {
        isSafeText,
        extraContext: sourceMeta.detail,
      })
      if (clean === undefined || tombstones.matches(clean)) continue
      pushUniqueBounded(memoryItems, seen, HONEYCOMB_MEMORIES_CAP, clean)
    }
  }

  const cueItems = [...voiceCueItems, ...otherCueItems].slice(0, HONEYCOMB_CUES_CAP)
  return [...noteItems, ...cueItems, ...memoryItems].slice(0, HONEYCOMB_MAX_ITEMS)
}

function readQqOwnerConversations(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  bounds: LocalDayBounds,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
  tombstones: CoreTombstoneMatcher,
): readonly string[] {
  if (!hasVerifiedQqOwner(prepare, tables)) return []

  const rows = prepare(
    "SELECT direction, sender_name, text, created_at FROM qq_chat_messages WHERE scope_key = 'owner_main' AND created_at >= ? AND created_at < ? ORDER BY created_at DESC, id DESC LIMIT ?",
  ).all(bounds.dayStartMs, bounds.dayEndMs, QQ_OWNER_QUERY_LIMIT)

  const recentTurnsDesc: string[] = []
  for (const row of rows) {
    if (recentTurnsDesc.length >= QQ_OWNER_MAX_ITEMS) break
    const direction = row['direction']
    if (direction !== 'in' && direction !== 'out') continue
    const createdAt = row['created_at']
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) continue
    if (createdAt < bounds.dayStartMs || createdAt >= bounds.dayEndMs) continue
    if (tombstones.matches(row['text'])) continue
    const speaker = direction === 'in' ? '主人' : '我'
    const prefix = `${formatClockHm(createdAt)} ${speaker}: `
    const maxTextChars = Math.max(1, QQ_OWNER_MAX_CHARS - Array.from(prefix).length)
    const cleanText = sanitizeCrossSurfaceSnippet(row['text'], maxTextChars, {
      checkConsent: direction === 'in',
      isSafeText,
    })
    if (cleanText === undefined || tombstones.matches(cleanText)) continue
    recentTurnsDesc.push(`${prefix}${cleanText}`)
  }

  return recentTurnsDesc.reverse()
}

function formatSurfPlatformLabel(raw: unknown): string {
  if (raw === 'bilibili') return 'B站'
  if (raw === 'douyin') return '抖音'
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim().slice(0, 16) : '视频'
}

function readSurfVideoList(
  prepare: (sql: string) => StatementSync,
  sql: string,
  bounds: LocalDayBounds,
  maxItems: number,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
  tombstones: CoreTombstoneMatcher,
): readonly string[] {
  const rows = prepare(sql).all(bounds.dayStartMs, bounds.dayEndMs, SHARED_VIDEOS_QUERY_LIMIT)
  const desc: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (desc.length >= maxItems) break
    if (!isRecord(row) || !isTimestampInRange(row['created_at_ms'], bounds.dayStartMs, bounds.dayEndMs)) continue
    if (tombstones.matches(row['title']) || tombstones.matches(row['digest'])) continue
    const platformLabel = formatSurfPlatformLabel(row['platform'])
    const prefix = `[${platformLabel}] `
    const cleanDigest = sanitizeCrossSurfaceSnippet(row['digest'], SIMULATED_SURF_DIGEST_MAX_CHARS, { isSafeText })
    if (cleanDigest !== undefined && tombstones.matches(cleanDigest)) continue
    const cleanMood = sanitizeCrossSurfaceSnippet(row['mood_tag'], 16, { isSafeText })
    const suffix = cleanDigest !== undefined
      ? `（${cleanDigest}${cleanMood !== undefined ? ` · 情绪:${cleanMood}` : ''}）`
      : ''
    const maxTitleChars = Math.max(1, SHARED_VIDEOS_MAX_CHARS - Array.from(prefix).length - Array.from(suffix).length)
    const cleanTitle = sanitizeCrossSurfaceSnippet(row['title'], maxTitleChars, { isSafeText })
    if (cleanTitle === undefined || tombstones.matches(cleanTitle)) continue
    const entry = `${prefix}${cleanTitle}${suffix}`
    const dedupKey = `${prefix}${cleanTitle}`.normalize('NFKC').toLowerCase()
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    desc.push(entry)
  }
  return desc.reverse()
}

function readSharedAndSimulatedVideos(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  bounds: LocalDayBounds,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
  tombstones: CoreTombstoneMatcher,
  logDebug: (message: string, error: unknown) => void,
): { readonly sharedVideos: readonly string[]; readonly simulatedSurfVideos: readonly string[] } {
  if (!tables.has('companion_surf_log')) return { sharedVideos: [], simulatedSurfVideos: [] }
  try {
    const sharedVideos = readSurfVideoList(
      prepare,
      'SELECT platform, title, digest, mood_tag, created_at_ms FROM companion_surf_log WHERE shared_to_owner = 1 AND created_at_ms >= ? AND created_at_ms < ? ORDER BY created_at_ms DESC, id DESC LIMIT ?',
      bounds,
      SHARED_VIDEOS_MAX_ITEMS,
      isSafeText,
      tombstones,
    )
    const simulatedSurfVideos = readSurfVideoList(
      prepare,
      'SELECT platform, title, digest, mood_tag, created_at_ms FROM companion_surf_log WHERE simulated_surf = 1 AND shared_to_owner = 0 AND created_at_ms >= ? AND created_at_ms < ? ORDER BY created_at_ms DESC, id DESC LIMIT ?',
      bounds,
      SIMULATED_SURF_MAX_ITEMS,
      isSafeText,
      tombstones,
    )
    return { sharedVideos, simulatedSurfVideos }
  } catch (error: unknown) {
    logDebug('companion: daily cross-surface shared video read skipped: %s', error)
    return { sharedVideos: [], simulatedSurfVideos: [] }
  }
}

function readSettledPromises(
  ctx: OptionalServiceReader | undefined,
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  bounds: LocalDayBounds,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
  tombstones: CoreTombstoneMatcher,
  logDebug: (message: string, error: unknown) => void,
): readonly string[] {
  if (!tables.has('commitments')) return []
  try {
    const rows = prepare(
      `SELECT status, text, session_id, updated_at, resolved_at
       FROM commitments
       WHERE kind = 'promise'
         AND status IN ('done', 'missed', 'expired')
         AND (
           (resolved_at IS NOT NULL AND resolved_at >= ? AND resolved_at < ?)
           OR (resolved_at IS NULL AND updated_at >= ? AND updated_at < ?)
         )
       ORDER BY COALESCE(resolved_at, updated_at) DESC
       LIMIT ?`,
    ).all(bounds.dayStartMs, bounds.dayEndMs, bounds.dayStartMs, bounds.dayEndMs, SETTLED_PROMISES_QUERY_LIMIT)
    const desc: string[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      if (desc.length >= SETTLED_PROMISES_MAX_ITEMS) break
      const rawStatus = row['status']
      if (rawStatus !== 'done' && rawStatus !== 'missed' && rawStatus !== 'expired') continue
      const rawSessionId = typeof row['session_id'] === 'string' ? row['session_id'] : ''
      if (rawSessionId.length > 0 && !isCueSessionAllowed(ctx, rawSessionId)) continue
      const settledAt = row['resolved_at'] ?? row['updated_at']
      if (!isTimestampInRange(settledAt, bounds.dayStartMs, bounds.dayEndMs)) continue
      if (tombstones.matches(row['text'])) continue
      const statusLabel = rawStatus === 'done' ? '已做到' : '未做到'
      const prefix = `[${statusLabel}] `
      const maxTextChars = Math.max(1, SETTLED_PROMISES_MAX_CHARS - Array.from(prefix).length)
      const cleanText = sanitizeCrossSurfaceSnippet(row['text'], maxTextChars, { isSafeText })
      if (cleanText === undefined || tombstones.matches(cleanText)) continue
      const entry = `${prefix}${cleanText}`
      const dedupKey = entry.normalize('NFKC').toLowerCase()
      if (seen.has(dedupKey)) continue
      seen.add(dedupKey)
      desc.push(entry)
    }
    return desc.reverse()
  } catch (error: unknown) {
    logDebug('companion: daily cross-surface settled promises read skipped: %s', error)
    return []
  }
}

/**
 * 读取指定本地自然日内 Honeycomb 桌面、QQ 主人私聊（`owner_main`）、当日分享视频与当日结算约定的跨面脱敏摘要。
 * @param ctx - 所属宿主上下文（可选挂载 `avenloCoreDb`）。
 * @param targetDate - 目标公历日期 `YYYY-MM-DD`。
 * @param isSafeText - 角色级安全文本守卫回调。
 * @returns 跨面脱敏摘要；无库、缺表、非法日期或无验证主人时对应数组为空。
 */
export function readDailyCrossSurfaceDigest(
  ctx: Context,
  targetDate: string,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
): DailyCrossSurfaceDigest {
  const bounds = resolveLocalDayBounds(targetDate)
  if (bounds === undefined) return EMPTY_DIGEST
  const logDebug = (message: string, error: unknown): void => {
    ctx.logger.debug(message, error)
  }
  let coreDb: AvenloCoreDbReadOnlyPort | undefined
  try {
    coreDb = readCoreDbReadOnlyPort(ctx)
  } catch (error: unknown) {
    logDebug('companion: daily cross-surface core db lookup skipped: %s', error)
    return EMPTY_DIGEST
  }
  if (coreDb === undefined) return EMPTY_DIGEST

  try {
    return coreDb.withRead((_db, prepare) => {
      const tables = inspectCoreTables(prepare, DIGEST_CORE_TABLES)
      if (tables.size === 0) return EMPTY_DIGEST
      const tombstones = loadCoreTombstoneMatcher(prepare, tables, logDebug)
      const honeycomb = readHoneycombInteractions(ctx, prepare, tables, bounds, isSafeText, tombstones, logDebug)
      const qqOwner = readQqOwnerConversations(prepare, tables, bounds, isSafeText, tombstones)
      const videos = readSharedAndSimulatedVideos(prepare, tables, bounds, isSafeText, tombstones, logDebug)
      const settledPromises = readSettledPromises(ctx, prepare, tables, bounds, isSafeText, tombstones, logDebug)
      return { honeycomb, qqOwner, sharedVideos: videos.sharedVideos, simulatedSurfVideos: videos.simulatedSurfVideos, settledPromises }
    }, EMPTY_DIGEST)
  } catch (error: unknown) {
    logDebug('companion: daily cross-surface digest read skipped: %s', error)
    return EMPTY_DIGEST
  }
}

/**
 * 将当日跨面真实互动摘要格式化为静默日记/日复盘提示块列表。
 * @param digest - 已脱敏的当日 Honeycomb、QQ 主人私聊、分享视频与结算约定摘要。
 * @returns 非空块列表（0–4 段），可直接展开进静默生成提示词数组。
 */
export function formatDailyCrossSurfacePromptBlocks(
  digest: Pick<DailyCrossSurfaceDigest, 'honeycomb' | 'qqOwner'> & Partial<Pick<DailyCrossSurfaceDigest, 'sharedVideos' | 'simulatedSurfVideos' | 'settledPromises'>>,
): readonly string[] {
  const blocks: string[] = []
  if (digest.honeycomb.length > 0) {
    blocks.push(
      `今日桌面（Honeycomb）真实互动摘录（真实发生，可自然融入今日回忆，严禁与搭子模拟行程混淆）：\n- ${digest.honeycomb.join('\n- ')}`,
    )
  }
  if (digest.qqOwner.length > 0) {
    blocks.push(
      `今日 QQ 与主人私聊互动（真实发生，含一问一答脉络，可与桌面互动一起自然写入今晚日记）：\n- ${digest.qqOwner.join('\n- ')}`,
    )
  }
  const sharedVideos = digest.sharedVideos ?? []
  if (sharedVideos.length > 0) {
    blocks.push(
      `今日分享给主人的视频（真实发生，可自然写入今日回忆，无需逐条罗列链接）：\n- ${sharedVideos.join('\n- ')}`,
    )
  }
  const simulatedSurfVideos = digest.simulatedSurfVideos ?? []
  if (simulatedSurfVideos.length > 0) {
    blocks.push(
      `今日自己闲逛刷到的视频（模拟闲暇，非与主人共同观看，可轻描淡写提及）：\n- ${simulatedSurfVideos.join('\n- ')}`,
    )
  }
  const settledPromises = digest.settledPromises ?? []
  if (settledPromises.length > 0) {
    blocks.push(
      `今日结算的共同约定（真实发生，可自然回味兑现的喜悦或温和复盘未兑现之处）：\n- ${settledPromises.join('\n- ')}`,
    )
  }
  return blocks
}

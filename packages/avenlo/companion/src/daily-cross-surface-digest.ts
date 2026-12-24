/**
 * 晚间日记与日复盘的跨面真实互动只读摘录（Honeycomb 桌面会话 + QQ 主人私聊）：
 * - 零跨包依赖，直接通过宿主共享 `avenloCoreDb` 只读探测表存在性并按当日自然日边界检索；
 * - 严格执行 QQ 主人身份墙（仅 `im_identities.is_owner = 1` 且 `scope_key = 'owner_main'`）、
 *   密钥/敏感词/仅本会话隔离与码点安全裁剪；
 * - 表缺失或服务未挂载时安全降级为空摘要，不抛错、不触盘建表。
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { clipBoundedText } from './generation-silent-helpers.ts'
import type { OptionalServiceReader } from './service-contracts.ts'
import { isRecord, readMemorySessionLens } from './shared.ts'

/** 当日跨面真实互动脱敏摘要。 */
export interface DailyCrossSurfaceDigest {
  readonly honeycomb: readonly string[]
  readonly qqOwner: readonly string[]
}

interface CoreDbReadOnlyPort {
  withRead<T>(fn: (db: DatabaseSync, prepare: (sql: string) => StatementSync) => T, fallback: T): T
}

interface LocalDayBounds {
  readonly dayStartMs: number
  readonly dayEndMs: number
}

const EMPTY_DIGEST: DailyCrossSurfaceDigest = { honeycomb: [], qqOwner: [] }
const TARGET_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u
const SESSION_ONLY_RE = /仅本会话/u
const HTML_TAG_RE = /<\/?[\w:-]+>/gu
const SECRET_LIKE_RE = new RegExp(
  [
    '\\bsk-[A-Za-z0-9_-]{16,}\\b',
    '|\\bgh[pousr]_[A-Za-z0-9]{20,}\\b',
    '|\\bAKIA[0-9A-Z]{16}\\b',
    '|-----BEGIN\\s+[A-Z0-9\\s-]*PRIVATE\\s+KEY-----',
    '|\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}\\b',
    '|(?:api[_-]?key|password|passwd|secret|access[_-]?token)\\s*[:=：]\\s*\\S{8,}',
  ].join(''),
  'iu',
)

const HONEYCOMB_MAX_ITEMS = 6
const HONEYCOMB_MAX_CHARS = 140
const HONEYCOMB_QUERY_LIMIT = 40
const QQ_OWNER_MAX_ITEMS = 12
const QQ_OWNER_MAX_CHARS = 120
const QQ_OWNER_QUERY_LIMIT = 16

const INSPECTED_TABLES_SQL =
  "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('memory_recent_notes', 'memory_cues', 'memories', 'qq_chat_messages', 'im_identities')"

function isCoreDbReadOnlyPort(value: unknown): value is CoreDbReadOnlyPort {
  return isRecord(value) && typeof value['withRead'] === 'function'
}

function readOptionalCoreDb(ctx: OptionalServiceReader | undefined): CoreDbReadOnlyPort | undefined {
  const raw = ctx?.get('avenloCoreDb')
  return isCoreDbReadOnlyPort(raw) ? raw : undefined
}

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

function formatLocalClockHm(epochMs: number): string {
  const date = new Date(epochMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function hasForbiddenText(text: string): boolean {
  return SESSION_ONLY_RE.test(text) || SECRET_LIKE_RE.test(text)
}

function collapseControlAndHtml(raw: string): string {
  const withoutTags = raw.replaceAll(HTML_TAG_RE, ' ')
  let cleaned = ''
  for (let i = 0; i < withoutTags.length; i += 1) {
    const code = withoutTags.charCodeAt(i)
    cleaned += code <= 0x1f || code === 0x7f ? ' ' : (withoutTags[i] ?? '')
  }
  return cleaned.replaceAll(/\s+/gu, ' ').trim()
}

function sanitizeCandidateText(
  raw: unknown,
  maxChars: number,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
  extraContext?: string,
): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (hasForbiddenText(trimmed)) return undefined
  if (extraContext !== undefined && hasForbiddenText(extraContext)) return undefined
  if (!isSafeText(extraContext === undefined ? [trimmed] : [trimmed, extraContext])) return undefined
  const collapsed = collapseControlAndHtml(trimmed)
  if (collapsed.length === 0 || hasForbiddenText(collapsed) || !isSafeText([collapsed])) return undefined
  const bounded = clipBoundedText(collapsed, maxChars)
  return bounded.length > 0 ? bounded : undefined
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

function pushUniqueHoneycomb(items: string[], seen: Set<string>, text: string | undefined): void {
  if (text === undefined || items.length >= HONEYCOMB_MAX_ITEMS) return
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
  logDebug: (message: string, error: unknown) => void,
): readonly string[] {
  const items: string[] = []
  const seen = new Set<string>()
  const { dayStartMs, dayEndMs } = bounds

  if (tables.has('memory_recent_notes') && items.length < HONEYCOMB_MAX_ITEMS) {
    const rows = prepare(
      "SELECT updated_at, payload_json FROM memory_recent_notes WHERE shared = 1 AND scope_kind = 'global' ORDER BY updated_at DESC LIMIT ?",
    ).all(HONEYCOMB_QUERY_LIMIT)
    for (const row of rows) {
      if (items.length >= HONEYCOMB_MAX_ITEMS) break
      const payload = parseJsonRecord(row['payload_json'], logDebug)
      if (payload === undefined) continue
      if (payload['sharing'] === 'session') continue
      if (typeof payload['workspaceId'] === 'string' && payload['workspaceId'].trim().length > 0) continue
      if (!isTimestampInRange(row['updated_at'], dayStartMs, dayEndMs) && !isTimestampInRange(payload['at'], dayStartMs, dayEndMs)) {
        continue
      }
      const sourceMeta = extractSourceMeta(payload)
      if (sourceMeta.fictional) continue
      const clean = sanitizeCandidateText(payload['text'], HONEYCOMB_MAX_CHARS, isSafeText, sourceMeta.detail)
      pushUniqueHoneycomb(items, seen, clean)
    }
  }

  if (tables.has('memory_cues') && items.length < HONEYCOMB_MAX_ITEMS) {
    const rows = prepare(
      'SELECT session_id, created_at, payload_json FROM memory_cues ORDER BY created_at DESC LIMIT ?',
    ).all(HONEYCOMB_QUERY_LIMIT)
    for (const row of rows) {
      if (items.length >= HONEYCOMB_MAX_ITEMS) break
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
      const clean = sanitizeCandidateText(payload['snippet'], HONEYCOMB_MAX_CHARS, isSafeText)
      pushUniqueHoneycomb(items, seen, clean)
    }
  }

  if (tables.has('memories') && items.length < HONEYCOMB_MAX_ITEMS) {
    const rows = prepare(
      "SELECT text, updated_at, payload_json FROM memories WHERE status = 'active' AND scope_kind = 'global' AND id NOT LIKE 'qq-owner:%' AND category != 'ai_background' ORDER BY updated_at DESC LIMIT ?",
    ).all(HONEYCOMB_QUERY_LIMIT)
    for (const row of rows) {
      if (items.length >= HONEYCOMB_MAX_ITEMS) break
      const payload = parseJsonRecord(row['payload_json'], logDebug)
      if (payload === undefined) continue
      const sourceMeta = extractSourceMeta(payload)
      if (sourceMeta.fictional) continue
      const expiresAt = payload['expiresAt']
      if (typeof expiresAt === 'string') {
        const expMs = Date.parse(expiresAt)
        if (Number.isFinite(expMs) && expMs <= dayStartMs) continue
      }
      const inDay = isTimestampInRange(row['updated_at'], dayStartMs, dayEndMs)
        || isTimestampInRange(payload['createdAt'], dayStartMs, dayEndMs)
        || isTimestampInRange(payload['lastUsedAt'], dayStartMs, dayEndMs)
      if (!inDay) continue
      const textCandidate = typeof row['text'] === 'string' && row['text'].trim().length > 0
        ? row['text']
        : payload['text']
      const clean = sanitizeCandidateText(textCandidate, HONEYCOMB_MAX_CHARS, isSafeText, sourceMeta.detail)
      pushUniqueHoneycomb(items, seen, clean)
    }
  }

  return items
}

function readQqOwnerConversations(
  prepare: (sql: string) => StatementSync,
  tables: ReadonlySet<string>,
  bounds: LocalDayBounds,
  isSafeText: (texts: readonly (string | undefined)[]) => boolean,
): readonly string[] {
  if (!tables.has('im_identities') || !tables.has('qq_chat_messages')) return []
  const verifiedOwner = prepare(
    "SELECT 1 AS verified FROM im_identities WHERE platform = 'qq' AND is_owner = 1 LIMIT 1",
  ).get()
  if (verifiedOwner === undefined) return []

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
    const speaker = direction === 'in' ? '主人' : '我'
    const prefix = `${formatLocalClockHm(createdAt)} ${speaker}: `
    const maxTextChars = Math.max(1, QQ_OWNER_MAX_CHARS - Array.from(prefix).length)
    const cleanText = sanitizeCandidateText(row['text'], maxTextChars, isSafeText)
    if (cleanText === undefined) continue
    recentTurnsDesc.push(`${prefix}${cleanText}`)
  }

  return recentTurnsDesc.reverse()
}

/**
 * 读取指定本地自然日内 Honeycomb 桌面与 QQ 主人私聊（`owner_main`）的跨面脱敏真实互动摘要。
 * @param ctx - 所属宿主上下文（可选挂载 `avenloCoreDb`）。
 * @param targetDate - 目标公历日期 `YYYY-MM-DD`。
 * @param isSafeText - 角色级安全文本守卫回调。
 * @returns 双面脱敏摘要；无库、缺表、非法日期或无验证主人时返回空数组。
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
  let coreDb: CoreDbReadOnlyPort | undefined
  try {
    coreDb = readOptionalCoreDb(ctx)
  } catch (error: unknown) {
    logDebug('companion: daily cross-surface core db lookup skipped: %s', error)
    return EMPTY_DIGEST
  }
  if (coreDb === undefined) return EMPTY_DIGEST

  try {
    return coreDb.withRead((_db, prepare) => {
      const tableRows = prepare(INSPECTED_TABLES_SQL).all()
      const tables = new Set<string>()
      for (const row of tableRows) {
        const name = row['name']
        if (typeof name === 'string') tables.add(name)
      }
      if (tables.size === 0) return EMPTY_DIGEST
      const honeycomb = readHoneycombInteractions(ctx, prepare, tables, bounds, isSafeText, logDebug)
      const qqOwner = readQqOwnerConversations(prepare, tables, bounds, isSafeText)
      return { honeycomb, qqOwner }
    }, EMPTY_DIGEST)
  } catch (error: unknown) {
    logDebug('companion: daily cross-surface digest read skipped: %s', error)
    return EMPTY_DIGEST
  }
}

/**
 * 将当日跨面真实互动摘要格式化为静默日记/日复盘提示块列表。
 * @param digest - 已脱敏的当日 Honeycomb 与 QQ 主人私聊摘要。
 * @returns 非空块列表（0–2 段），可直接展开进静默生成提示词数组。
 */
export function formatDailyCrossSurfacePromptBlocks(digest: DailyCrossSurfaceDigest): readonly string[] {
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
  return blocks
}

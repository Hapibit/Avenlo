// Adapted from dsh-aurabot-qq/src/bili/{api.js,vision.js} and dsh-aurabot-qq-mods/modules/douyin (MIT).
import { createHash } from 'node:crypto'
import {
  BILI_RISK_CODES,
  extractBiliHttpRiskCode,
  extractDouyinRouterData,
  fetchDouyinShareDigest,
  frameTimes,
  locateBiliVideoshotTile,
  resolveDouyinViaOffscreenDriver,
  watchBiliVideoFrames,
  type BiliVideoshotTile,
  type CropImageTileFn,
  type DouyinOffscreenDriver,
  type VideoLinkDigest,
} from './bili-frame-watcher.ts'
import { isAllowedMediaHost, safeFetchMediaBuffer } from './media-guard.ts'
import { BILI_API_MAX_BYTES, BILI_HOST_RE, DOUYIN_HOST_RE, isRecord } from './qq-shared-utils.ts'
import {
  asSqlString,
  resolveSqlRunner,
  sliceUtf16Safe,
  type AttentionFocusState,
  type AvenloSqlSource,
  type DshAttachmentsServiceLike,
  type DshLlmServiceLike,
  type LoggerLike,
  type QqSurfWatchMode,
  type SqlRunner,
} from './types.ts'

export {
  extractDouyinRouterData,
  fetchDouyinShareDigest,
  frameTimes,
  locateBiliVideoshotTile,
  resolveDouyinViaOffscreenDriver,
  type BiliVideoshotTile,
  type DouyinOffscreenDriver,
  type VideoLinkDigest,
}

/** Hard lock forbidding public Bilibili/Douyin comment posting during idle surfing. */
export const PUBLIC_COMMENT_DISABLED = true as const
/** 24-hour platform risk-control pause duration in milliseconds. */
export const BILI_RISK_BACKOFF_MS = 24 * 60 * 60 * 1000
const BILI_WBI_CACHE_TTL_MS = 6 * 60 * 60 * 1000
const BILI_BV_RE = /\b(BV[0-9A-Za-z]{10})\b/u
const BILI_AV_RE = /\bav(\d+)\b/iu

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
] as const

/** SQLite DDL for idle video surfing logs (`simulated_surf = 1`) and platform risk backoff. */
export const COMPANION_SURF_DDL = `
CREATE TABLE IF NOT EXISTS companion_surf_log (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  platform              TEXT NOT NULL CHECK (platform IN ('bilibili', 'douyin')),
  video_id              TEXT NOT NULL,
  title                 TEXT NOT NULL,
  digest                TEXT NOT NULL,
  mood_tag              TEXT NOT NULL DEFAULT 'curious',
  attention_level       TEXT NOT NULL CHECK (attention_level IN ('L2_IDLE_TRANSITION', 'L3_DEEP_IDLE')),
  tokens_used           INTEGER NOT NULL DEFAULT 0,
  simulated_surf        INTEGER NOT NULL DEFAULT 1 CHECK (simulated_surf = 1),
  shared_to_owner       INTEGER NOT NULL DEFAULT 0 CHECK (shared_to_owner IN (0, 1)),
  author                TEXT NOT NULL DEFAULT '',
  url                   TEXT NOT NULL DEFAULT '',
  duration_sec          INTEGER NOT NULL DEFAULT 0,
  watch_mode            TEXT NOT NULL DEFAULT 'metadata_only',
  frames_sampled        INTEGER NOT NULL DEFAULT 0,
  frame_timestamps_json TEXT NOT NULL DEFAULT '[]',
  created_at_ms         INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_surf_backoff (
  platform              TEXT PRIMARY KEY,
  paused_until_ms       INTEGER NOT NULL,
  last_risk_code        INTEGER NOT NULL
);`.trim()

/**
 * Extract an allowlisted HTTPS target URL from a QQ Ark/mini-app JSON card payload.
 * @param rawJsonString - Raw OneBot `json` segment string.
 * @returns Validated allowlisted HTTPS URL or `null`.
 */
export function extractUrlFromQqArkJson(rawJsonString: string): string | null {
  try {
    const m = (JSON.parse(rawJsonString) as {
      meta?: { detail_1?: { qqdocurl?: string; url?: string }; news?: { jumpUrl?: string }; video?: { pcJumpUrl?: string } }
    }).meta
    const url = m?.detail_1?.qqdocurl ?? m?.detail_1?.url ?? m?.news?.jumpUrl ?? m?.video?.pcJumpUrl
    if (typeof url !== 'string') return null
    const trimmed = url.trim()
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !isAllowedMediaHost(parsed.hostname)) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Derive the 32-char Bilibili WBI mixin key from `img_key` and `sub_key`.
 * @param imgKey - Bilibili nav `img_url` stem.
 * @param subKey - Bilibili nav `sub_url` stem.
 * @returns 32-character WBI mixin key.
 */
export function deriveBiliMixinKey(imgKey: string, subKey: string): string {
  const raw = `${imgKey}${subKey}`
  return MIXIN_KEY_ENC_TAB.map(idx => raw[idx] ?? '').join('').slice(0, 32)
}

/**
 * Sign Bilibili WBI query parameters with `wts` and MD5 `w_rid`.
 * @param params - Unsigned query key/value map.
 * @param imgKey - Bilibili nav `img_url` stem.
 * @param subKey - Bilibili nav `sub_url` stem.
 * @param wtsSec - Unix timestamp in seconds.
 * @returns Signed query string, `w_rid` digest, and `wts`.
 */
export function signBiliWbiParams(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
  wtsSec = Math.floor(Date.now() / 1000),
): { query: string; w_rid: string; wts: number } {
  const working: Record<string, string> = {}
  for (const [k, v] of Object.entries(params)) {
    if (k === 'wts' || k === 'w_rid') continue
    working[k] = `${v}`.replace(/[!'()*]/gu, '')
  }
  working.wts = String(wtsSec)
  const sorted = Object.keys(working).sort().map(k => `${encodeURIComponent(k)}=${encodeURIComponent(working[k] ?? '')}`).join('&')
  const w_rid = createHash('md5').update(`${sorted}${deriveBiliMixinKey(imgKey, subKey)}`).digest('hex')
  return { query: `${sorted}&w_rid=${w_rid}`, w_rid, wts: wtsSec }
}

/**
 * Compute a clamped `{ start, end }` time window centered around `atSec`.
 * @param durationSec - Total video duration in seconds.
 * @param atSec - Target timestamp in seconds.
 * @param spanSec - Window width in seconds.
 * @returns Clamped `{ start, end }` window.
 */
export function windowAt(durationSec: number, atSec: number, spanSec = 24): { start: number; end: number } {
  const total = Math.max(1, Math.floor(durationSec))
  const half = Math.max(2, Math.floor(spanSec / 2))
  const start = Math.max(0, Math.min(total, Math.floor(atSec)) - half)
  return { start, end: Math.min(total, start + half * 2) }
}

const VALID_WATCH_MODES: ReadonlySet<QqSurfWatchMode> = new Set([
  'frames_vision',
  'videoshot_only',
  'metadata_only',
  'chat_link',
])

function normalizeWatchMode(raw: unknown): QqSurfWatchMode {
  return typeof raw === 'string' && VALID_WATCH_MODES.has(raw as QqSurfWatchMode)
    ? (raw as QqSurfWatchMode)
    : 'metadata_only'
}

function parseFrameTimestampsJson(raw: unknown): number[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(n => Number(n))
      .filter(n => Number.isFinite(n) && n >= 0)
      .map(n => Math.trunc(n))
      .slice(0, 8)
  } catch (err) {
    if (err instanceof SyntaxError) return []
    throw err
  }
}

/** Persisted idle surfing log entry returned by `CompanionSurfLedger.listRecentEntries`. */
export interface SurfLedgerEntry {
  readonly id: number
  readonly platform: 'bilibili' | 'douyin'
  readonly videoId: string
  readonly title: string
  readonly digest: string
  readonly moodTag: string
  readonly tokensUsed: number
  readonly simulatedSurf: true
  readonly sharedToOwner?: boolean | undefined
  readonly author?: string | undefined
  readonly url?: string | undefined
  readonly durationSec?: number | undefined
  readonly watchMode?: QqSurfWatchMode | undefined
  readonly framesSampled?: number | undefined
  readonly frameTimestampsSec?: readonly number[] | undefined
  readonly createdAtMs: number
}

/** SQLite ledger enforcing `L2/L3` idle-only video surfing, 12k token daily budget, and 24h risk backoff. */
export class CompanionSurfLedger {
  readonly #sql: SqlRunner
  /** Create an idle surfing ledger and risk-backoff store, running idempotent column migrations.
   * @param source - Host `AvenloCoreDbPort` or standalone `SqlDatabaseLike`.
   */
  constructor(source: AvenloSqlSource) {
    this.#sql = resolveSqlRunner(source)
    this.#sql.execDdl(COMPANION_SURF_DDL)
    this.#migrateSchema()
  }

  #migrateSchema(): void {
    this.#sql.writeTx((prepare, db) => {
      const cols = new Set(
        prepare('PRAGMA table_info(companion_surf_log)').all().map(r => asSqlString(r.name)),
      )
      if (!cols.has('author')) db.exec("ALTER TABLE companion_surf_log ADD COLUMN author TEXT NOT NULL DEFAULT ''")
      if (!cols.has('url')) db.exec("ALTER TABLE companion_surf_log ADD COLUMN url TEXT NOT NULL DEFAULT ''")
      if (!cols.has('duration_sec')) db.exec('ALTER TABLE companion_surf_log ADD COLUMN duration_sec INTEGER NOT NULL DEFAULT 0')
      if (!cols.has('watch_mode')) db.exec("ALTER TABLE companion_surf_log ADD COLUMN watch_mode TEXT NOT NULL DEFAULT 'metadata_only'")
      if (!cols.has('frames_sampled')) db.exec('ALTER TABLE companion_surf_log ADD COLUMN frames_sampled INTEGER NOT NULL DEFAULT 0')
      if (!cols.has('frame_timestamps_json')) db.exec("ALTER TABLE companion_surf_log ADD COLUMN frame_timestamps_json TEXT NOT NULL DEFAULT '[]'")
    })
  }

  /**
   * Check whether idle surfing is permitted under the current focus state, backoff window, and token cap.
   * @param input - Platform, focus level, and optional token cap/clock.
   * @returns Decision flag and diagnostic reason.
   */
  canSurfNow(input: { platform: 'bilibili' | 'douyin'; focusState: AttentionFocusState; dailyTokensCap?: number | undefined; nowMs?: number | undefined }): { allowed: boolean; reason: string } {
    if (input.focusState !== 'L2_IDLE_TRANSITION' && input.focusState !== 'L3_DEEP_IDLE') {
      return { allowed: false, reason: `focus_state_blocked:${input.focusState}` }
    }
    const now = input.nowMs ?? Date.now()
    const paused = this.getPausedUntilMs(input.platform)
    if (paused !== null && paused > now) return { allowed: false, reason: 'platform_risk_backoff_active' }
    if (this.tokensUsedSince(now - 86_400_000) >= (input.dailyTokensCap ?? 12_000)) {
      return { allowed: false, reason: 'daily_surf_token_budget_exhausted' }
    }
    return { allowed: true, reason: 'idle_window_open' }
  }

  /**
   * Record a Bilibili risk-control code (`10031`/`12051`/`12015`) and pause surfing for 24 hours.
   * @param platform - Video platform identifier.
   * @param code - Upstream API error code.
   * @param nowMs - Current timestamp in milliseconds.
   * @returns `true` when `code` triggered a 24-hour pause.
   */
  recordRiskCode(platform: 'bilibili' | 'douyin', code: number, nowMs = Date.now()): boolean {
    if (!BILI_RISK_CODES.has(code)) return false
    this.#sql.writeTx((prepare) => {
      prepare(
        `INSERT INTO companion_surf_backoff (platform, paused_until_ms, last_risk_code) VALUES (?, ?, ?)
         ON CONFLICT(platform) DO UPDATE SET paused_until_ms = excluded.paused_until_ms, last_risk_code = excluded.last_risk_code`,
      ).run(platform, nowMs + BILI_RISK_BACKOFF_MS, code)
    }, 'companion_surf')
    return true
  }

  /**
   * Read the active risk-control pause deadline for `platform`, if any.
   * @param platform - Video platform identifier.
   * @returns Pause expiration timestamp in milliseconds or `null`.
   */
  getPausedUntilMs(platform: 'bilibili' | 'douyin'): number | null {
    return this.#sql.read((prepare) => {
      const row = prepare('SELECT paused_until_ms FROM companion_surf_backoff WHERE platform = ?').get(platform)
      return typeof row?.paused_until_ms === 'number' ? row.paused_until_ms : null
    }, null)
  }

  /**
   * Sum surfing tokens consumed since `cutoffMs`.
   * @param cutoffMs - Window start timestamp in milliseconds.
   * @returns Total tokens consumed in the window.
   */
  tokensUsedSince(cutoffMs: number): number {
    return this.#sql.read(
      prepare => Number(prepare('SELECT COALESCE(SUM(tokens_used), 0) AS t FROM companion_surf_log WHERE created_at_ms >= ?').get(cutoffMs)?.t ?? 0),
      0,
    )
  }

  /**
   * Append an idle video surfing diary entry (`simulated_surf = 1`, zero public comments).
   * @param input - Video digest, mood tag, idle focus state, metadata, and token cost.
   * @returns Inserted row id.
   */
  recordSurfEntry(input: {
    platform: 'bilibili' | 'douyin'
    videoId: string
    title: string
    digest: string
    moodTag?: string | undefined
    focusState: AttentionFocusState
    tokensUsed: number
    author?: string | undefined
    url?: string | undefined
    durationSec?: number | undefined
    watchMode?: QqSurfWatchMode | undefined
    framesSampled?: number | undefined
    frameTimestampsSec?: readonly number[] | undefined
    nowMs?: number | undefined
  }): number {
    if (input.focusState !== 'L2_IDLE_TRANSITION' && input.focusState !== 'L3_DEEP_IDLE') {
      throw new Error(`Cannot record surf entry during active focus state: ${input.focusState}`)
    }
    const cleanTimestamps = (input.frameTimestampsSec ?? [])
      .filter(n => Number.isFinite(n) && n >= 0)
      .map(n => Math.trunc(n))
      .slice(0, 8)
    const framesSampled = Math.max(0, Math.min(8, Math.trunc(input.framesSampled ?? cleanTimestamps.length)))
    return this.#sql.writeTx((prepare) => {
      const res = prepare(
        `INSERT INTO companion_surf_log (
           platform, video_id, title, digest, mood_tag, attention_level,
           tokens_used, simulated_surf, shared_to_owner,
           author, url, duration_sec, watch_mode, frames_sampled, frame_timestamps_json,
           created_at_ms
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.platform,
        sliceUtf16Safe(input.videoId.trim(), 64),
        sliceUtf16Safe(input.title.trim(), 120),
        sliceUtf16Safe(input.digest.trim(), 320),
        sliceUtf16Safe((input.moodTag ?? 'curious').trim(), 24),
        input.focusState,
        Math.max(0, Math.trunc(input.tokensUsed)),
        sliceUtf16Safe((input.author ?? '').trim(), 64),
        sliceUtf16Safe((input.url ?? '').trim(), 256),
        Math.max(0, Math.trunc(input.durationSec ?? 0)),
        normalizeWatchMode(input.watchMode),
        framesSampled,
        JSON.stringify(cleanTimestamps),
        input.nowMs ?? Date.now(),
      )
      return Number(res.lastInsertRowid)
    }, 'companion_surf')
  }

  /**
   * Check whether `(platform, videoId)` was already logged within `windowMs` before `nowMs`.
   * @param platform - Video platform identifier.
   * @param videoId - Normalized video identifier.
   * @param windowMs - Deduplication window in milliseconds.
   * @param nowMs - Current timestamp in milliseconds.
   * @returns `true` when a recent matching entry exists.
   */
  hasRecentEntry(platform: 'bilibili' | 'douyin', videoId: string, windowMs: number, nowMs = Date.now()): boolean {
    const cleanId = sliceUtf16Safe(videoId.trim(), 64)
    if (!cleanId) return false
    const cutoff = nowMs - Math.max(0, Math.trunc(windowMs))
    return this.#sql.read((prepare) => {
      const row = prepare(
        'SELECT 1 AS ok FROM companion_surf_log WHERE platform = ? AND video_id = ? AND created_at_ms >= ? LIMIT 1',
      ).get(platform, cleanId, cutoff)
      return row !== undefined
    }, false)
  }

  /**
   * Persist a Bilibili or Douyin video link shared in QQ chat (`watchMode = 'chat_link'`),
   * deduplicated within a 60-minute rolling window.
   * @param input - Video metadata and validated HTTPS link.
   * @returns Inserted row id or `null` when deduplicated.
   */
  recordChatLinkEntry(input: {
    readonly platform: 'bilibili' | 'douyin'
    readonly videoId: string
    readonly title: string
    readonly digest: string
    readonly author?: string | undefined
    readonly url: string
    readonly durationSec?: number | undefined
    readonly sharedToOwner?: boolean | undefined
    readonly nowMs?: number | undefined
  }): number | null {
    const t = input.nowMs ?? Date.now()
    if (this.hasRecentEntry(input.platform, input.videoId, 60 * 60_000, t)) {
      if (input.sharedToOwner === true) {
        const cleanId = sliceUtf16Safe(input.videoId.trim(), 64)
        const cutoff = t - 60 * 60_000
        this.#sql.writeTx((prepare) => {
          prepare(
            `UPDATE companion_surf_log
             SET shared_to_owner = 1
             WHERE id = (
               SELECT id FROM companion_surf_log
               WHERE platform = ? AND video_id = ? AND created_at_ms >= ?
               ORDER BY created_at_ms DESC, id DESC LIMIT 1
             ) AND shared_to_owner = 0`,
          ).run(input.platform, cleanId, cutoff)
        }, 'companion_surf')
      }
      return null
    }
    const entryId = this.recordSurfEntry({
      platform: input.platform,
      videoId: input.videoId,
      title: input.title,
      digest: input.digest,
      author: input.author,
      url: input.url,
      durationSec: input.durationSec,
      watchMode: 'chat_link',
      framesSampled: 0,
      frameTimestampsSec: [],
      moodTag: 'shared',
      focusState: 'L2_IDLE_TRANSITION',
      tokensUsed: 0,
      nowMs: t,
    })
    if (input.sharedToOwner === true) this.markSharedToOwner(entryId)
    return entryId
  }

  /**
   * Mark a stored surfing log entry as shared to Owner QQ (`shared_to_owner = 1`).
   * @param entryId - `companion_surf_log.id` row id.
   * @returns `true` when the row transitioned from `0` to `1`.
   */
  markSharedToOwner(entryId: number): boolean {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) return false
    return this.#sql.writeTx((prepare) => {
      const res = prepare('UPDATE companion_surf_log SET shared_to_owner = 1 WHERE id = ? AND shared_to_owner = 0').run(entryId)
      return Number(res.changes) > 0
    }, 'companion_surf')
  }

  /**
   * List recent idle surfing diary rows ordered newest first.
   * @param limit - Maximum rows to return (clamped to `1..50`).
   * @returns Recent surfing entries.
   */
  listRecentEntries(limit = 20): SurfLedgerEntry[] {
    return this.#sql.read(prepare =>
      prepare('SELECT * FROM companion_surf_log ORDER BY created_at_ms DESC, id DESC LIMIT ?')
        .all(Math.max(1, Math.min(50, Math.trunc(limit))))
        .map(r => ({
          id: Number(r.id),
          platform: r.platform === 'douyin' ? 'douyin' : 'bilibili',
          videoId: asSqlString(r.video_id),
          title: asSqlString(r.title),
          digest: asSqlString(r.digest),
          moodTag: asSqlString(r.mood_tag),
          tokensUsed: Number(r.tokens_used ?? 0),
          simulatedSurf: true as const,
          sharedToOwner: Number(r.shared_to_owner ?? 0) === 1,
          author: asSqlString(r.author),
          url: asSqlString(r.url),
          durationSec: Math.max(0, Math.trunc(Number(r.duration_sec ?? 0) || 0)),
          watchMode: normalizeWatchMode(r.watch_mode),
          framesSampled: Math.max(0, Math.trunc(Number(r.frames_sampled ?? 0) || 0)),
          frameTimestampsSec: parseFrameTimestampsJson(r.frame_timestamps_json),
          createdAtMs: Number(r.created_at_ms),
        })), [])
  }
}

interface BiliWbiCacheEntry {
  readonly imgKey: string
  readonly subKey: string
  readonly expiresAtMs: number
}

let biliWbiKeyCache: BiliWbiCacheEntry | null = null

/** Clear the cached 6-hour Bilibili WBI key pair across tests or session resets. */
export function clearBiliWbiKeyCache(): void {
  biliWbiKeyCache = null
}

function extractWbiStem(rawUrl: string | undefined): string {
  if (!rawUrl) return ''
  try {
    const file = new URL(rawUrl).pathname.split('/').pop() ?? ''
    return file.replace(/\.[^.]+$/u, '')
  } catch {
    return ''
  }
}

function parseBiliVideoIdFromText(text: string): { bvid?: string; aid?: string } | null {
  const bv = BILI_BV_RE.exec(text)?.[1]
  if (bv) return { bvid: bv }
  const av = BILI_AV_RE.exec(text)?.[1]
  if (av) return { aid: av }
  return null
}

async function fetchBiliJson(
  url: string,
  headers: Record<string, string>,
  opts?: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
    readonly signal?: AbortSignal | undefined
  },
): Promise<Record<string, unknown> | null> {
  const fetched = await safeFetchMediaBuffer(url, {
    maxBytes: BILI_API_MAX_BYTES,
    headers,
    fetchImpl: opts?.fetchImpl,
    resolveHostIps: opts?.resolveHostIps,
    signal: opts?.signal,
  })
  const parsed: unknown = JSON.parse(fetched.buffer.toString('utf8'))
  return isRecord(parsed) ? parsed : null
}

async function resolveBiliTargetId(
  urlOrId: string,
  opts?: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
    readonly signal?: AbortSignal | undefined
  },
): Promise<{ bvid?: string; aid?: string } | null> {
  opts?.signal?.throwIfAborted()
  const trimmed = urlOrId.trim()
  if (!trimmed) return null
  if (/^BV[0-9A-Za-z]{10}$/u.test(trimmed)) return { bvid: trimmed }
  const avOnly = /^av(\d+)$/iu.exec(trimmed)?.[1]
  if (avOnly) return { aid: avOnly }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !BILI_HOST_RE.test(parsed.hostname)) {
    return null
  }
  const direct = parseBiliVideoIdFromText(`${parsed.pathname}${parsed.search}`)
  if (direct) return direct
  if (parsed.hostname.toLowerCase() === 'b23.tv') {
    const resolved = await safeFetchMediaBuffer(parsed.toString(), {
      maxBytes: 64 * 1024,
      maxHops: 3,
      headers: { Referer: 'https://www.bilibili.com/' },
      fetchImpl: opts?.fetchImpl,
      resolveHostIps: opts?.resolveHostIps,
      signal: opts?.signal,
    })
    return parseBiliVideoIdFromText(resolved.finalUrl) ?? parseBiliVideoIdFromText(resolved.buffer.toString('utf8'))
  }
  return null
}

/**
 * Fetch a read-only Bilibili video digest via `safeFetchMediaBuffer` (anonymous `b_3`, 6h cached WBI keys, risk backoff).
 * @param urlOrId - Bilibili URL (`b23.tv` / `*.bilibili.com`), `BV...`, or `av...`.
 * @param opts - Optional transport hooks, risk ledger, and clock override.
 * @returns Normalized video digest or `null` when unavailable or blocked by risk control.
 */
async function resolveBiliWbiKeys(
  headers: Record<string, string>,
  surf: CompanionSurfLedger | undefined,
  opts: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
    readonly signal?: AbortSignal | undefined
  } | undefined,
  nowMs: number,
): Promise<{ readonly keys: BiliWbiCacheEntry | null; readonly riskCode?: number | undefined }> {
  if (biliWbiKeyCache && biliWbiKeyCache.expiresAtMs > nowMs) {
    return { keys: biliWbiKeyCache }
  }
  const nav = await fetchBiliJson('https://api.bilibili.com/x/web-interface/nav', headers, opts)
  if (nav && typeof nav.code === 'number' && nav.code !== 0) {
    surf?.recordRiskCode('bilibili', nav.code, nowMs)
    if (BILI_RISK_CODES.has(nav.code)) return { keys: null, riskCode: nav.code }
  }
  const wbiImg = isRecord(nav?.data) && isRecord(nav.data.wbi_img) ? nav.data.wbi_img : null
  const imgKey = extractWbiStem(wbiImg ? asSqlString(wbiImg.img_url) : undefined)
  const subKey = extractWbiStem(wbiImg ? asSqlString(wbiImg.sub_url) : undefined)
  if (imgKey && subKey) {
    const keys: BiliWbiCacheEntry = { imgKey, subKey, expiresAtMs: nowMs + BILI_WBI_CACHE_TTL_MS }
    biliWbiKeyCache = keys
    return { keys }
  }
  return { keys: null }
}

export async function fetchBiliVideoDigest(
  urlOrId: string,
  opts?: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
    readonly surf?: CompanionSurfLedger | undefined
    readonly nowMs?: number | undefined
    readonly getBiliCookie?: (() => string | null) | undefined
    readonly signal?: AbortSignal | undefined
  },
): Promise<VideoLinkDigest | null> {
  opts?.signal?.throwIfAborted()
  const nowMs = opts?.nowMs ?? Date.now()
  try {
    const target = await resolveBiliTargetId(urlOrId, opts)
    if (!target) return null
    const baseHeaders: Record<string, string> = { Referer: 'https://www.bilibili.com/' }

    const authCookie = opts?.getBiliCookie?.()?.trim() || ''
    let headers: Record<string, string> = authCookie
      ? { ...baseHeaders, Cookie: authCookie }
      : baseHeaders
    if (!authCookie) {
      const spi = await fetchBiliJson('https://api.bilibili.com/x/frontend/finger/spi', baseHeaders, opts)
      if (spi && typeof spi.code === 'number' && spi.code !== 0) {
        opts?.surf?.recordRiskCode('bilibili', spi.code, nowMs)
        if (BILI_RISK_CODES.has(spi.code)) return null
      }
      const buvid3 = isRecord(spi?.data) ? asSqlString(spi.data.b_3) : ''
      if (buvid3) headers = { ...baseHeaders, Cookie: `buvid3=${buvid3}` }
    }

    const wbi = await resolveBiliWbiKeys(headers, opts?.surf, opts, nowMs)
    if (wbi.riskCode !== undefined) return null
    const wbiKeys = wbi.keys

    const queryParams: Record<string, string | number> = target.bvid
      ? { bvid: target.bvid }
      : { aid: target.aid ?? '' }
    const query = wbiKeys
      ? signBiliWbiParams(queryParams, wbiKeys.imgKey, wbiKeys.subKey, Math.floor(nowMs / 1000)).query
      : new URLSearchParams(Object.entries(queryParams).map(([k, v]) => [k, String(v)])).toString()

    const view = await fetchBiliJson(`https://api.bilibili.com/x/web-interface/view?${query}`, headers, opts)
    if (!view) return null
    if (typeof view.code === 'number' && view.code !== 0) {
      opts?.surf?.recordRiskCode('bilibili', view.code, nowMs)
      return null
    }
    const data = isRecord(view.data) ? view.data : null
    if (!data) return null
    const owner = isRecord(data.owner) ? data.owner : null
    const videoId = asSqlString(data.bvid) || (data.aid !== undefined ? `av${asSqlString(data.aid)}` : (target.bvid ?? `av${target.aid ?? ''}`))
    if (!videoId) return null
    return {
      platform: 'bilibili',
      videoId: sliceUtf16Safe(videoId, 64),
      title: sliceUtf16Safe(asSqlString(data.title).trim(), 120),
      author: sliceUtf16Safe(asSqlString(owner?.name).trim(), 64),
      desc: sliceUtf16Safe(asSqlString(data.desc).trim(), 320),
      durationSec: Math.max(0, Math.round(Number(data.duration ?? 0) || 0)),
    }
  } catch (err) {
    if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err
    const riskCode = extractBiliHttpRiskCode(err)
    if (riskCode !== undefined) opts?.surf?.recordRiskCode('bilibili', riskCode, nowMs)
    return null
  }
}

/**
 * Route an allowlisted Bilibili or Douyin HTTPS link to the corresponding read-only video digest fetcher.
 * @param url - Candidate HTTPS video URL.
 * @param opts - Optional transport hooks, offscreen driver, risk ledger, and clock override.
 * @returns Normalized video digest or `null`.
 */
export async function fetchVideoLinkDigest(
  url: string,
  opts?: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
    readonly offscreenDriver?: DouyinOffscreenDriver | undefined
    readonly surf?: CompanionSurfLedger | undefined
    readonly nowMs?: number | undefined
    readonly getBiliCookie?: (() => string | null) | undefined
    readonly signal?: AbortSignal | undefined
    readonly log?: LoggerLike | undefined
  },
): Promise<VideoLinkDigest | null> {
  opts?.signal?.throwIfAborted()
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
  if (BILI_HOST_RE.test(parsed.hostname)) return fetchBiliVideoDigest(parsed.toString(), opts)
  if (DOUYIN_HOST_RE.test(parsed.hostname)) return fetchDouyinShareDigest(parsed.toString(), opts)
  return null
}

/**
 * Execute one read-only Bilibili popular surfing tick (`simulated_surf = 1`, zero public comments).
 * When `manualTrigger` is true, bypasses only the idle focus-state gate while still enforcing risk backoff and daily token cap.
 * @param input - Surfing ledger, current attention focus level, token budget cap, and transport hooks.
 * @returns Tick outcome indicating whether a new video digest was logged.
 */
export async function runIdleSurfTick(input: {
  readonly surf: CompanionSurfLedger
  readonly focusState: AttentionFocusState
  readonly manualTrigger?: boolean | undefined
  readonly dailyTokensCap?: number | undefined
  readonly frameCount?: number | undefined
  readonly llm?: DshLlmServiceLike | undefined
  readonly attachments?: DshAttachmentsServiceLike | undefined
  readonly preferredSelection?: { readonly provider: string; readonly model: string } | undefined
  readonly cropImageTile?: CropImageTileFn | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly nowMs?: number | undefined
  readonly getBiliCookie?: (() => string | null) | undefined
  readonly log?: LoggerLike | undefined
  readonly shareToOwner?: ((entry: {
    readonly entryId: number
    readonly videoId: string
    readonly title: string
    readonly digest: string
    readonly url: string
  }) => Promise<boolean>) | undefined
}): Promise<{
  readonly surfed: boolean
  readonly reason: string
  readonly entryId?: number | undefined
  readonly sharedToOwner?: boolean | undefined
}> {
  const effectiveFocusState: AttentionFocusState = input.manualTrigger
    ? (input.focusState === 'L3_DEEP_IDLE' ? 'L3_DEEP_IDLE' : 'L2_IDLE_TRANSITION')
    : input.focusState
  const gate = input.surf.canSurfNow({
    platform: 'bilibili',
    focusState: effectiveFocusState,
    dailyTokensCap: input.dailyTokensCap,
    nowMs: input.nowMs,
  })
  if (!gate.allowed) return { surfed: false, reason: gate.reason }
  try {
    const authCookie = input.getBiliCookie?.()?.trim() || ''
    const headers: Record<string, string> = authCookie
      ? { Referer: 'https://www.bilibili.com/', Cookie: authCookie }
      : { Referer: 'https://www.bilibili.com/' }
    const nowMs = input.nowMs ?? Date.now()
    let popularQuery = 'ps=10&pn=1'
    try {
      const wbi = await resolveBiliWbiKeys(headers, input.surf, { fetchImpl: input.fetchImpl, resolveHostIps: input.resolveHostIps }, nowMs)
      if (wbi.riskCode !== undefined) return { surfed: false, reason: `bilibili_api_code:${wbi.riskCode}` }
      if (wbi.keys) {
        popularQuery = signBiliWbiParams({ ps: 10, pn: 1 }, wbi.keys.imgKey, wbi.keys.subKey, Math.floor(nowMs / 1000)).query
      }
    } catch (wbiErr) {
      input.log?.warn?.(`[avenlo-qq] Bilibili WBI key fetch skipped for popular feed: ${wbiErr instanceof Error ? wbiErr.message : String(wbiErr)}`)
    }
    const json = await fetchBiliJson(
      `https://api.bilibili.com/x/web-interface/popular?${popularQuery}`,
      headers,
      { fetchImpl: input.fetchImpl, resolveHostIps: input.resolveHostIps },
    )
    if (!json) return { surfed: false, reason: 'invalid_popular_response' }
    if (typeof json.code === 'number' && json.code !== 0) {
      input.surf.recordRiskCode('bilibili', json.code, input.nowMs)
      return { surfed: false, reason: `bilibili_api_code:${json.code}` }
    }
    const list = isRecord(json.data) && Array.isArray(json.data.list) ? json.data.list : []
    const seen = new Set(
      input.surf.listRecentEntries(50)
        .filter(e => e.platform === 'bilibili')
        .map(e => e.videoId),
    )
    for (const rawItem of list) {
      if (!isRecord(rawItem)) continue
      const videoId = sliceUtf16Safe(asSqlString(rawItem.bvid).trim() || (rawItem.aid !== undefined ? `av${asSqlString(rawItem.aid)}` : ''), 64)
      if (!videoId || seen.has(videoId)) continue
      const title = sliceUtf16Safe(asSqlString(rawItem.title).trim() || videoId, 120)
      const owner = isRecord(rawItem.owner) ? asSqlString(rawItem.owner.name).trim() : ''
      const rawDesc = asSqlString(rawItem.desc).trim()
      const durationSec = Math.max(0, Math.round(Number(rawItem.duration ?? 0) || 0))
      const url = `https://www.bilibili.com/video/${videoId}`
      const watched = await watchBiliVideoFrames({
        bvid: videoId,
        title,
        author: owner,
        desc: rawDesc,
        durationSec,
        frameCount: input.frameCount ?? 4,
        headers,
        llm: input.llm,
        attachments: input.attachments,
        preferredSelection: input.preferredSelection,
        cropImageTile: input.cropImageTile,
        fetchImpl: input.fetchImpl,
        resolveHostIps: input.resolveHostIps,
        nowMs: input.nowMs,
        log: input.log,
      })
      if (watched.riskCode !== undefined) {
        input.surf.recordRiskCode('bilibili', watched.riskCode, input.nowMs)
        return { surfed: false, reason: `bilibili_api_code:${watched.riskCode}` }
      }
      const entryId = input.surf.recordSurfEntry({
        platform: 'bilibili',
        videoId,
        title,
        digest: watched.digest,
        author: owner,
        url,
        durationSec,
        watchMode: watched.watchMode,
        framesSampled: watched.framesSampled,
        frameTimestampsSec: watched.frameTimestampsSec,
        moodTag: 'curious',
        focusState: effectiveFocusState,
        tokensUsed: watched.tokensUsed,
        nowMs: input.nowMs,
      })
      let sharedToOwner = false
      if (input.shareToOwner) {
        try {
          if (await input.shareToOwner({ entryId, videoId, title, digest: watched.digest, url })) {
            input.surf.markSharedToOwner(entryId)
            sharedToOwner = true
          }
        } catch (shareErr) {
          input.log?.warn?.(
            `[avenlo-qq] Bilibili surf owner share skipped: ${shareErr instanceof Error ? shareErr.message : String(shareErr)}`,
          )
        }
      }
      return { surfed: true, reason: 'surfed_popular_bilibili', entryId, sharedToOwner }
    }
    return { surfed: false, reason: 'no_unseen_popular_video' }
  } catch (err) {
    const riskCode = extractBiliHttpRiskCode(err)
    if (riskCode !== undefined) {
      input.surf.recordRiskCode('bilibili', riskCode, input.nowMs)
      return { surfed: false, reason: `bilibili_api_code:${riskCode}` }
    }
    const msg = err instanceof Error ? err.message : String(err)
    return { surfed: false, reason: `fetch_error:${sliceUtf16Safe(msg, 80)}` }
  }
}

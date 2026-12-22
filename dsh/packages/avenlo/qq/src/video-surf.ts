// Adapted from dsh-aurabot-qq/src/bili/{api.js,vision.js} and dsh-aurabot-qq-mods/modules/douyin (MIT).
import { createHash } from 'node:crypto'
import { isAllowedMediaHost } from './media-guard.ts'
import { resolveSqlRunner, sliceUtf16Safe, type AttentionFocusState, type AvenloSqlSource, type SqlRunner } from './types.ts'

/** Hard lock forbidding public Bilibili/Douyin comment posting during idle surfing. */
export const PUBLIC_COMMENT_DISABLED = true as const
/** 24-hour platform risk-control pause duration in milliseconds. */
export const BILI_RISK_BACKOFF_MS = 24 * 60 * 60 * 1000
const BILI_RISK_CODES = new Set([10031, 12051, 12015])

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
] as const

/** SQLite DDL for idle video surfing logs (`simulated_surf = 1`) and platform risk backoff. */
export const COMPANION_SURF_DDL = `
CREATE TABLE IF NOT EXISTS companion_surf_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  platform          TEXT NOT NULL CHECK (platform IN ('bilibili', 'douyin')),
  video_id          TEXT NOT NULL,
  title             TEXT NOT NULL,
  digest            TEXT NOT NULL,
  mood_tag          TEXT NOT NULL DEFAULT 'curious',
  attention_level   TEXT NOT NULL CHECK (attention_level IN ('L2_IDLE_TRANSITION', 'L3_DEEP_IDLE')),
  tokens_used       INTEGER NOT NULL DEFAULT 0,
  simulated_surf    INTEGER NOT NULL DEFAULT 1 CHECK (simulated_surf = 1),
  shared_to_owner   INTEGER NOT NULL DEFAULT 0 CHECK (shared_to_owner IN (0, 1)),
  created_at_ms     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS companion_surf_backoff (
  platform          TEXT PRIMARY KEY,
  paused_until_ms   INTEGER NOT NULL,
  last_risk_code    INTEGER NOT NULL
);`.trim()

/**
 * Extract an HTTPS target URL from a QQ Ark/mini-app JSON card payload.
 * @param rawJsonString - Raw OneBot `json` segment string.
 * @returns Extracted HTTPS URL or `null`.
 */
export function extractUrlFromQqArkJson(rawJsonString: string): string | null {
  try {
    const m = (JSON.parse(rawJsonString) as {
      meta?: { detail_1?: { qqdocurl?: string; url?: string }; news?: { jumpUrl?: string }; video?: { pcJumpUrl?: string } }
    }).meta
    const url = m?.detail_1?.qqdocurl ?? m?.detail_1?.url ?? m?.news?.jumpUrl ?? m?.video?.pcJumpUrl
    return typeof url === 'string' && url.startsWith('https://') ? url.trim() : null
  } catch (err) {
    return err instanceof Error ? null : null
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
  const working: Record<string, string> = { wts: `${wtsSec}` }
  for (const [k, v] of Object.entries(params)) working[k] = `${v}`.replace(/[!'()*]/gu, '')
  const sorted = Object.keys(working).sort().map(k => `${encodeURIComponent(k)}=${encodeURIComponent(working[k] ?? '')}`).join('&')
  const w_rid = createHash('md5').update(`${sorted}${deriveBiliMixinKey(imgKey, subKey)}`).digest('hex')
  return { query: `${sorted}&w_rid=${w_rid}`, w_rid, wts: wtsSec }
}

/**
 * Pick interior timestamps (seconds) for representative video frame sampling.
 * @param durationSec - Video duration in seconds.
 * @param count - Number of sample timestamps (1..8).
 * @returns Sorted unique sample timestamps in seconds.
 */
export function frameTimes(durationSec: number, count = 4): number[] {
  const d = Math.max(1, Math.floor(durationSec))
  const n = Math.max(1, Math.min(8, Math.floor(count)))
  if (d <= 2) return [0]
  const seen = new Set<number>()
  for (let i = 1; i <= n; i += 1) seen.add(Math.max(1, Math.min(d - 1, Math.round((d * i) / (n + 1)))))
  return [...seen]
}

/** Candidate Bilibili DASH video stream entry. */
export interface DashVideoStreamCandidate {
  readonly id: number
  readonly baseUrl: string
  readonly codecs?: string | undefined
  readonly bandwidth?: number | undefined
}

/**
 * Select the lowest-bandwidth AVC 360p/480p stream suitable for lightweight frame extraction.
 * @param streams - Available DASH video streams.
 * @returns Preferred stream candidate or `null`.
 */
export function pickVideoStream(streams: readonly DashVideoStreamCandidate[]): DashVideoStreamCandidate | null {
  if (!streams.length) return null
  const avc = streams.filter(s => (s.codecs ?? '').toLowerCase().startsWith('avc'))
  return [...(avc.length ? avc : streams)].sort((a, b) => {
    const ap = a.id === 16 || a.id === 32 ? 0 : 1
    const bp = b.id === 16 || b.id === 32 ? 0 : 1
    return ap - bp || (a.bandwidth ?? Number.MAX_SAFE_INTEGER) - (b.bandwidth ?? Number.MAX_SAFE_INTEGER)
  })[0] ?? null
}

/**
 * Partition a video's leading 6 minutes into progressive danmaku/subtitle inspection windows.
 * @param durationSec - Total video duration in seconds.
 * @returns Ordered `{ start, end }` windows in seconds.
 */
export function progressiveWindows(durationSec: number): Array<{ start: number; end: number }> {
  const total = Math.max(1, Math.floor(durationSec))
  const edges = [0, 30, 90, 180, 360]
  const out: Array<{ start: number; end: number }> = []
  for (let i = 0; i + 1 < edges.length; i += 1) {
    const start = edges[i] ?? 0
    const nextEdge = edges[i + 1] ?? total
    if (start >= total) break
    out.push({ start, end: Math.min(total, nextEdge) })
  }
  return out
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

/** Located Bilibili `videoshot` sprite sheet URL and crop coordinates. */
export interface BiliVideoshotTile {
  readonly sheetUrl: string
  readonly tileX: number
  readonly tileY: number
  readonly width: number
  readonly height: number
}

/**
 * Resolve the sprite sheet URL and pixel crop rectangle for a Bilibili `videoshot` timestamp.
 * @param meta - Bilibili `videoshot` metadata object.
 * @param atSec - Target playback timestamp in seconds.
 * @returns Sprite sheet URL and positive tile bounds, or `null` when invalid.
 */
export function locateBiliVideoshotTile(
  meta: { img_x_len: number; img_y_len: number; img_x_size: number; img_y_size: number; image: readonly string[]; index: readonly number[] },
  atSec: number,
): BiliVideoshotTile | null {
  if (!meta.image.length || !meta.index.length || meta.img_x_size <= 0 || meta.img_y_size <= 0 || !Number.isFinite(atSec)) return null
  const xLen = Math.max(1, meta.img_x_len || 10)
  const perSheet = xLen * Math.max(1, meta.img_y_len || 10)
  let idx = 0
  for (let i = 0; i < meta.index.length && (meta.index[i] ?? 0) <= atSec; i += 1) idx = i
  const raw = meta.image[Math.min(meta.image.length - 1, Math.floor(idx / perSheet))]
  if (!raw) return null
  const local = idx % perSheet
  return {
    sheetUrl: raw.startsWith('//') ? `https:${raw}` : raw,
    tileX: (local % xLen) * meta.img_x_size,
    tileY: Math.floor(local / xLen) * meta.img_y_size,
    width: meta.img_x_size,
    height: meta.img_y_size,
  }
}

/**
 * Parse embedded `window._ROUTER_DATA = {...}` JSON from Douyin HTML using balanced-brace scanning.
 * @param html - Raw Douyin share page HTML.
 * @returns Parsed router object or `null`.
 */
export function extractDouyinRouterData(html: string): Record<string, unknown> | null {
  const m = /_ROUTER_DATA\s*=\s*\{/u.exec(html)
  if (!m) return null
  const openIdx = m.index + m[0].length - 1
  let depth = 0; let inStr = false; let esc = false
  for (let i = openIdx; i < html.length; i += 1) {
    const ch = html[i]
    if (inStr) {
      if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth += 1
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(openIdx, i + 1)) as Record<string, unknown> } catch (err) { return err instanceof Error ? null : null }
    }
  }
  return null
}

/** Isolated Electron offscreen BrowserWindow driver (`persist:douyin` partition) for anti-crawl fallback. */
export interface DouyinOffscreenDriver {
  openIsolated(opts: { readonly url: string; readonly partition: 'persist:douyin'; readonly timeoutMs: number }): Promise<{
    readHtml(): Promise<string>
    captureVideoUrl?(): Promise<string | null>
    dispose(): Promise<void>
  }>
}

/**
 * Resolve Douyin `_ROUTER_DATA` and video stream URL inside an isolated `persist:douyin` offscreen partition.
 * @param shareUrl - Validated HTTPS Douyin URL.
 * @param driver - Host offscreen browser driver.
 * @param timeoutMs - Navigation timeout in milliseconds.
 * @returns Extracted router payload and allowlisted CDN stream URL.
 */
export async function resolveDouyinViaOffscreenDriver(
  shareUrl: string,
  driver: DouyinOffscreenDriver,
  timeoutMs = 12_000,
): Promise<{ readonly routerData: Record<string, unknown> | null; readonly videoUrl: string | null }> {
  const parsed = new URL(shareUrl)
  if (parsed.protocol !== 'https:' || !isAllowedMediaHost(parsed.hostname)) {
    throw new Error(`Disallowed Douyin URL host: ${parsed.hostname}`)
  }
  const handle = await driver.openIsolated({ url: parsed.toString(), partition: 'persist:douyin', timeoutMs })
  try {
    const routerData = extractDouyinRouterData(await handle.readHtml())
    const rawVid = (await handle.captureVideoUrl?.()) ?? null
    const videoUrl = rawVid && rawVid.startsWith('https://') && isAllowedMediaHost(new URL(rawVid).hostname) ? rawVid : null
    return { routerData, videoUrl }
  } finally {
    await handle.dispose()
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
  readonly createdAtMs: number
}

/** SQLite ledger enforcing `L2/L3` idle-only video surfing, 12k token daily budget, and 24h risk backoff. */
export class CompanionSurfLedger {
  readonly #sql: SqlRunner
  /** Create an idle surfing ledger and risk-backoff store.
   * @param source - Host `AvenloCoreDbPort` or standalone `SqlDatabaseLike`.
   */
  constructor(source: AvenloSqlSource) {
    this.#sql = resolveSqlRunner(source)
    this.#sql.execDdl(COMPANION_SURF_DDL)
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
    this.#sql.writeTx(prepare => {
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
    return this.#sql.read(prepare => {
      const row = prepare(`SELECT paused_until_ms FROM companion_surf_backoff WHERE platform = ?`).get(platform)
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
      prepare => Number(prepare(`SELECT COALESCE(SUM(tokens_used), 0) AS t FROM companion_surf_log WHERE created_at_ms >= ?`).get(cutoffMs)?.t ?? 0),
      0,
    )
  }

  /**
   * Append an idle video surfing diary entry (`simulated_surf = 1`, zero public comments).
   * @param input - Video digest, mood tag, idle focus state, and token cost.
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
    nowMs?: number | undefined
  }): number {
    if (input.focusState !== 'L2_IDLE_TRANSITION' && input.focusState !== 'L3_DEEP_IDLE') {
      throw new Error(`Cannot record surf entry during active focus state: ${input.focusState}`)
    }
    return this.#sql.writeTx(prepare => {
      const res = prepare(
        `INSERT INTO companion_surf_log (platform, video_id, title, digest, mood_tag, attention_level, tokens_used, simulated_surf, shared_to_owner, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
      ).run(
        input.platform,
        sliceUtf16Safe(input.videoId.trim(), 64),
        sliceUtf16Safe(input.title.trim(), 120),
        sliceUtf16Safe(input.digest.trim(), 320),
        sliceUtf16Safe((input.moodTag ?? 'curious').trim(), 24),
        input.focusState,
        Math.max(0, Math.trunc(input.tokensUsed)),
        input.nowMs ?? Date.now(),
      )
      return Number(res.lastInsertRowid)
    }, 'companion_surf')
  }

  /**
   * List recent idle surfing diary rows ordered newest first.
   * @param limit - Maximum rows to return (clamped to `1..50`).
   * @returns Recent surfing entries.
   */
  listRecentEntries(limit = 20): SurfLedgerEntry[] {
    return this.#sql.read(prepare =>
      prepare(`SELECT * FROM companion_surf_log ORDER BY created_at_ms DESC, id DESC LIMIT ?`)
        .all(Math.max(1, Math.min(50, Math.trunc(limit))))
        .map(r => ({
          id: Number(r.id),
          platform: (r.platform === 'douyin' ? 'douyin' : 'bilibili') as 'bilibili' | 'douyin',
          videoId: String(r.video_id),
          title: String(r.title),
          digest: String(r.digest),
          moodTag: String(r.mood_tag),
          tokensUsed: Number(r.tokens_used ?? 0),
          simulatedSurf: true as const,
          createdAtMs: Number(r.created_at_ms),
        })), [])
  }
}

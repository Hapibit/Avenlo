/**
 * Bilibili `videoshot` sprite-sheet frame watching (with dynamic vision model impression),
 * read-only Douyin hot/trending surfing, and runtime surf orchestration.
 *
 * @module packages/avenlo/qq/src/bili-frame-watcher.ts
 */

import { createHash } from 'node:crypto'
import { isAllowedMediaHost, safeFetchMediaBuffer } from './media-guard.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { QqChatService } from './qq-chat-service.ts'
import type { QqOutboundRateLimiter } from './qq-humanize.ts'
import { buildOutboundMessageSegments } from './qq-onebot-codec.ts'
import {
  asSqlString,
  DAILY_SURF_TOKENS_CAP,
  sliceUtf16Safe,
  type AttentionFocusState,
  type DshAttachmentsServiceLike,
  type DshLlmServiceLike,
  type LoggerLike,
  type QqSurfTriggerInput,
  type QqSurfWatchMode,
} from './types.ts'
import type { QqMemoryAdapter } from './memory-lens.ts'
import type { CompanionSurfLedger } from './video-surf.ts'
import { askVisionModel, resolveModelSelectionAsync } from './vision-router.ts'

const BILI_API_MAX_BYTES = 1_048_576
const BILI_SPRITE_MAX_BYTES = 2 * 1024 * 1024
const MAX_SPRITE_SHEETS = 2
const DOUYIN_TRENDING_URL = 'https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/'
const DOUYIN_TRENDING_MAX_BYTES = 1_048_576
const DOUYIN_HTML_MAX_BYTES = 2 * 1024 * 1024
const DOUYIN_HOST_RE = /^(?:[^.]+\.)*(?:ies)?douyin\.com$/iu
const DOUYIN_MAX_JSON_DEPTH = 16
const DEFAULT_AUTO_SHARE_MIN_INTERVAL_MS = 2 * 60 * 60_000
const DEFAULT_MAX_AUTO_SHARES_PER_DAY = 4
const MOBILE_DOUYIN_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

/** Normalized read-only video metadata digest extracted from Bilibili or Douyin. */
export interface VideoLinkDigest {
  readonly platform: 'bilibili' | 'douyin'
  readonly videoId: string
  readonly title: string
  readonly author: string
  readonly desc: string
  readonly durationSec: number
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
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = openIdx; i < html.length; i += 1) {
    const ch = html[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth += 1
    else if (ch === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(openIdx, i + 1)) as Record<string, unknown>
      } catch {
        return null
      }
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
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !DOUYIN_HOST_RE.test(parsed.hostname)) {
    throw new Error(`Disallowed Douyin URL host: ${parsed.hostname}`)
  }
  const handle = await driver.openIsolated({ url: parsed.toString(), partition: 'persist:douyin', timeoutMs })
  try {
    const routerData = extractDouyinRouterData(await handle.readHtml())
    const rawVid = (await handle.captureVideoUrl?.()) ?? null
    let videoUrl: string | null = null
    if (rawVid && rawVid.startsWith('https://')) {
      try {
        const parsedVid = new URL(rawVid)
        if (parsedVid.protocol === 'https:' && !parsedVid.username && !parsedVid.password && isAllowedMediaHost(parsedVid.hostname)) {
          videoUrl = parsedVid.toString()
        }
      } catch {
        videoUrl = null
      }
    }
    return { routerData, videoUrl }
  } finally {
    await handle.dispose()
  }
}

function findDouyinItem(node: unknown, depth = 0, maxDepth = DOUYIN_MAX_JSON_DEPTH): Record<string, unknown> | null {
  if (depth > maxDepth || !isRecord(node)) return null
  if (isRecord(node.videoInfoRes) && Array.isArray(node.videoInfoRes.item_list) && isRecord(node.videoInfoRes.item_list[0])) {
    return node.videoInfoRes.item_list[0]
  }
  if (Array.isArray(node.item_list) && isRecord(node.item_list[0])) return node.item_list[0]
  if (isRecord(node.aweme_detail)) return node.aweme_detail
  if (typeof node.aweme_id === 'string' && typeof node.desc === 'string') return node
  for (const value of Object.values(node)) {
    const found = findDouyinItem(value, depth + 1, maxDepth)
    if (found) return found
  }
  return null
}

function routerDataToDouyinDigest(routerData: Record<string, unknown> | null, fallbackUrl: string): VideoLinkDigest | null {
  if (!routerData) return null
  const item = findDouyinItem(routerData)
  if (!item) return null
  const authorObj = isRecord(item.author) ? item.author : null
  const videoObj = isRecord(item.video) ? item.video : null
  const rawId = asSqlString(item.aweme_id).trim()
    || /\/video\/(\d+)/u.exec(fallbackUrl)?.[1]
    || ''
  if (!rawId) return null
  const rawDuration = Number(videoObj?.duration ?? item.duration ?? 0) || 0
  const durationSec = rawDuration >= 1000 ? Math.round(rawDuration / 1000) : Math.max(0, Math.round(rawDuration))
  const desc = sliceUtf16Safe(asSqlString(item.desc).trim(), 320)
  return {
    platform: 'douyin',
    videoId: sliceUtf16Safe(rawId, 64),
    title: sliceUtf16Safe(asSqlString(item.title).trim() || desc || rawId, 120),
    author: sliceUtf16Safe(asSqlString(authorObj?.nickname).trim(), 64),
    desc,
    durationSec,
  }
}

/**
 * Fetch a read-only Douyin share digest via `safeFetchMediaBuffer`, with optional isolated offscreen fallback.
 * @param shareUrl - Allowlisted HTTPS Douyin URL.
 * @param opts - Optional transport hooks and offscreen browser driver.
 * @returns Normalized Douyin digest or `null`.
 */
export async function fetchDouyinShareDigest(
  shareUrl: string,
  opts?: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
    readonly offscreenDriver?: DouyinOffscreenDriver | undefined
  },
): Promise<VideoLinkDigest | null> {
  let parsed: URL
  try {
    parsed = new URL(shareUrl.trim())
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !DOUYIN_HOST_RE.test(parsed.hostname)) {
    return null
  }
  try {
    const fetched = await safeFetchMediaBuffer(parsed.toString(), {
      maxBytes: DOUYIN_HTML_MAX_BYTES,
      headers: { 'User-Agent': MOBILE_DOUYIN_UA },
      fetchImpl: opts?.fetchImpl,
      resolveHostIps: opts?.resolveHostIps,
    })
    const direct = routerDataToDouyinDigest(extractDouyinRouterData(fetched.buffer.toString('utf8')), fetched.finalUrl)
    if (direct) return direct
  } catch {
    if (!opts?.offscreenDriver) return null
  }
  if (!opts?.offscreenDriver) return null
  try {
    const resolved = await resolveDouyinViaOffscreenDriver(parsed.toString(), opts.offscreenDriver)
    return routerDataToDouyinDigest(resolved.routerData, parsed.toString())
  } catch {
    return null
  }
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val)
}

function sniffSpriteMime(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (
    buf.length >= 8
    && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6) {
    const gifSig = buf.subarray(0, 6).toString('ascii')
    if (gifSig === 'GIF87a' || gifSig === 'GIF89a') return 'image/gif'
  }
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) return 'image/webp'
  return null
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
  meta: {
    img_x_len: number
    img_y_len: number
    img_x_size: number
    img_y_size: number
    image: readonly string[]
    index: readonly number[]
  },
  atSec: number,
): BiliVideoshotTile | null {
  if (!meta.image.length || !meta.index.length || meta.img_x_size <= 0 || meta.img_y_size <= 0 || !Number.isFinite(atSec)) return null
  const xLen = Math.max(1, meta.img_x_len || 10)
  const perSheet = xLen * Math.max(1, meta.img_y_len || 10)
  let idx = 0
  for (let i = 0; i < meta.index.length && (meta.index[i] ?? 0) <= atSec; i += 1) idx = i
  const raw = meta.image[Math.min(meta.image.length - 1, Math.floor(idx / perSheet))]
  if (!raw) return null
  const candidate = raw.startsWith('//') ? `https:${raw}` : raw
  let sheetUrl: string
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !isAllowedMediaHost(parsed.hostname)) {
      return null
    }
    sheetUrl = parsed.toString()
  } catch {
    return null
  }
  const local = idx % perSheet
  return {
    sheetUrl,
    tileX: (local % xLen) * meta.img_x_size,
    tileY: Math.floor(local / xLen) * meta.img_y_size,
    width: meta.img_x_size,
    height: meta.img_y_size,
  }
}

/** Result returned by `watchBiliVideoFrames` describing watch depth, sampled frames, and watch impression. */
export interface BiliFrameWatchResult {
  readonly watchMode: QqSurfWatchMode
  readonly framesSampled: number
  readonly frameTimestampsSec: readonly number[]
  readonly digest: string
  readonly tokensUsed: number
}

function parseVideoshotMeta(data: Record<string, unknown>): {
  img_x_len: number
  img_y_len: number
  img_x_size: number
  img_y_size: number
  image: string[]
  index: number[]
} | null {
  const rawImage = Array.isArray(data.image) ? data.image : []
  const rawIndex = Array.isArray(data.index) ? data.index : []
  const image = rawImage.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
  const index = rawIndex
    .map(n => Number(n))
    .filter(n => Number.isFinite(n) && n >= 0)
  const imgXSize = Number(data.img_x_size ?? 0)
  const imgYSize = Number(data.img_y_size ?? 0)
  if (
    image.length === 0
    || index.length === 0
    || !Number.isFinite(imgXSize)
    || !Number.isFinite(imgYSize)
    || imgXSize <= 0
    || imgYSize <= 0
  ) {
    return null
  }
  return {
    img_x_len: Math.max(1, Math.trunc(Number(data.img_x_len ?? 10) || 10)),
    img_y_len: Math.max(1, Math.trunc(Number(data.img_y_len ?? 10) || 10)),
    img_x_size: Math.trunc(imgXSize),
    img_y_size: Math.trunc(imgYSize),
    image,
    index,
  }
}

/**
 * Sample Bilibili `videoshot` sprite sheets for a video and optionally describe the sampled frames
 * via the host's dynamic provider-aware vision model. Cleanly degrades from `frames_vision` ->
 * `videoshot_only` -> `metadata_only` without ever calling unconfigured providers.
 * @param input - Video metadata, frame count (`0..8`), optional vision services, and transport hooks.
 * @returns Watch mode, sampled frame telemetry, impression digest, and token cost estimate.
 */
export async function watchBiliVideoFrames(input: {
  readonly bvid: string
  readonly title: string
  readonly author: string
  readonly desc: string
  readonly durationSec: number
  readonly frameCount: number
  readonly headers?: Record<string, string> | undefined
  readonly llm?: DshLlmServiceLike | undefined
  readonly attachments?: DshAttachmentsServiceLike | undefined
  readonly preferredSelection?: { readonly provider: string; readonly model: string } | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly nowMs?: number | undefined
  readonly log?: LoggerLike | undefined
}): Promise<BiliFrameWatchResult> {
  const fallbackDigest = sliceUtf16Safe(
    input.author && input.desc ? `${input.author}: ${input.desc}` : input.desc || input.author || input.title,
    320,
  )
  const metadataTokens = Math.max(10, Math.min(400, Math.ceil((input.title.length + fallbackDigest.length) / 2)))
  const requestedFrames = Number.isFinite(input.frameCount) ? Math.trunc(input.frameCount) : 0
  const cleanBvid = input.bvid.trim()
  if (requestedFrames <= 0 || !cleanBvid) {
    return {
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      digest: fallbackDigest,
      tokensUsed: metadataTokens,
    }
  }

  const clampedFrames = Math.max(1, Math.min(8, requestedFrames))
  const timestamps = frameTimes(Math.max(input.durationSec, 30), clampedFrames)
  const headers = input.headers ?? { Referer: 'https://www.bilibili.com/' }

  let meta: ReturnType<typeof parseVideoshotMeta> = null
  try {
    const shotUrl = `https://api.bilibili.com/x/player/videoshot?bvid=${encodeURIComponent(cleanBvid)}&index=1`
    const fetched = await safeFetchMediaBuffer(shotUrl, {
      maxBytes: BILI_API_MAX_BYTES,
      headers,
      fetchImpl: input.fetchImpl,
      resolveHostIps: input.resolveHostIps,
      log: input.log,
    })
    const parsed: unknown = JSON.parse(fetched.buffer.toString('utf8'))
    if (isRecord(parsed) && (parsed.code === undefined || parsed.code === 0) && isRecord(parsed.data)) {
      meta = parseVideoshotMeta(parsed.data)
    }
  } catch (err) {
    input.log?.warn?.(
      `[avenlo-qq] Bilibili videoshot fetch degraded to metadata_only: ${err instanceof Error ? err.message : String(err)}`,
    )
    return {
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      digest: fallbackDigest,
      tokensUsed: metadataTokens,
    }
  }

  if (!meta) {
    return {
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      digest: fallbackDigest,
      tokensUsed: metadataTokens,
    }
  }

  const uniqueSheetUrls: string[] = []
  const sampledTimestamps: number[] = []
  for (const ts of timestamps) {
    const tile = locateBiliVideoshotTile(meta, ts)
    if (!tile) continue
    sampledTimestamps.push(ts)
    if (!uniqueSheetUrls.includes(tile.sheetUrl) && uniqueSheetUrls.length < MAX_SPRITE_SHEETS) {
      uniqueSheetUrls.push(tile.sheetUrl)
    }
  }

  if (sampledTimestamps.length === 0 || uniqueSheetUrls.length === 0) {
    return {
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      digest: fallbackDigest,
      tokensUsed: metadataTokens,
    }
  }

  const imageParts: Array<{ readonly type: 'image'; readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; readonly data: string }> = []
  for (const sheetUrl of uniqueSheetUrls) {
    try {
      const sheetRes = await safeFetchMediaBuffer(sheetUrl, {
        maxBytes: BILI_SPRITE_MAX_BYTES,
        headers: { Referer: 'https://www.bilibili.com/' },
        fetchImpl: input.fetchImpl,
        resolveHostIps: input.resolveHostIps,
        log: input.log,
      })
      const mime = sniffSpriteMime(sheetRes.buffer)
      if (mime) {
        imageParts.push({
          type: 'image',
          mediaType: mime,
          data: sheetRes.buffer.toString('base64'),
        })
      }
    } catch (err) {
      input.log?.warn?.(
        `[avenlo-qq] Bilibili sprite sheet fetch skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  if (imageParts.length > 0 && input.llm && input.attachments) {
    try {
      const resolvedSel = await resolveModelSelectionAsync(
        input.preferredSelection ?? { provider: '', model: '' },
        input.llm,
        'deepseek-official',
        'deepseek-flash',
        input.log,
      )
      if (resolvedSel.provider && resolvedSel.model) {
        const tsSummary = sampledTimestamps.map(sec => `${sec}s`).join('、')
        const prompt = [
          `你刚刚在 B 站看完了《${sliceUtf16Safe(input.title, 80)}》`,
          input.author ? `（UP主：${sliceUtf16Safe(input.author, 32)}）` : '',
          `，这是按 ${tsSummary} 抽帧的缩略图拼图。`,
          '请用自然、生动的中文第一人称观后感概括你实际看到的画面内容与亮点，控制在 180 字以内，不要编造未出现的细节。',
        ].join('')
        const answer = await askVisionModel(
          {
            llm: input.llm,
            attachments: input.attachments,
            nowMs: () => input.nowMs ?? Date.now(),
            log: input.log,
          },
          {
            preferred: { ...resolvedSel, reasoningEffort: 'off' },
            content: [{ type: 'text', text: prompt }, ...imageParts],
            maxTokens: 320,
            maxOutputChars: 180,
          },
        )
        const impression = answer.text.trim()
        if (answer.route.supportsImage && impression.length > 0) {
          return {
            watchMode: 'frames_vision',
            framesSampled: sampledTimestamps.length,
            frameTimestampsSec: sampledTimestamps,
            digest: sliceUtf16Safe(impression, 180),
            tokensUsed: Math.max(metadataTokens, Math.min(800, metadataTokens + 160 * imageParts.length)),
          }
        }
      }
    } catch (err) {
      input.log?.warn?.(
        `[avenlo-qq] Bilibili frame vision impression degraded to videoshot_only: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  return {
    watchMode: 'videoshot_only',
    framesSampled: sampledTimestamps.length,
    frameTimestampsSec: sampledTimestamps,
    digest: fallbackDigest,
    tokensUsed: metadataTokens,
  }
}

/** Result returned by Bilibili or Douyin idle/manual surfing ticks. */
export interface SurfTickResult {
  readonly surfed: boolean
  readonly reason: string
  readonly entryId?: number | undefined
  readonly sharedToOwner?: boolean | undefined
}

/**
 * Execute one read-only Douyin hot/trending surfing tick (`simulated_surf = 1`, zero public comments).
 * Returns honest `douyin_anticrawl_blocked` whenever Douyin blocks, errors, or yields empty trends.
 * @param input - Surfing ledger, focus state, budget cap, transport hooks, and optional owner share callback.
 * @returns Honest surf outcome.
 */
export async function runDouyinIdleSurfTick(input: {
  readonly surf: CompanionSurfLedger
  readonly focusState: AttentionFocusState
  readonly manualTrigger?: boolean | undefined
  readonly dailyTokensCap?: number | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly nowMs?: number | undefined
  readonly log?: LoggerLike | undefined
  readonly shareToOwner?: ((entry: {
    readonly entryId: number
    readonly platform: 'bilibili' | 'douyin'
    readonly videoId: string
    readonly title: string
    readonly digest: string
    readonly url: string
  }) => Promise<boolean>) | undefined
}): Promise<SurfTickResult> {
  const effectiveFocusState: AttentionFocusState = input.manualTrigger
    ? (input.focusState === 'L3_DEEP_IDLE' ? 'L3_DEEP_IDLE' : 'L2_IDLE_TRANSITION')
    : input.focusState
  const gate = input.surf.canSurfNow({
    platform: 'douyin',
    focusState: effectiveFocusState,
    dailyTokensCap: input.dailyTokensCap,
    nowMs: input.nowMs,
  })
  if (!gate.allowed) return { surfed: false, reason: gate.reason }

  let parsed: unknown
  try {
    const fetched = await safeFetchMediaBuffer(DOUYIN_TRENDING_URL, {
      maxBytes: DOUYIN_TRENDING_MAX_BYTES,
      headers: {
        'User-Agent': MOBILE_DOUYIN_UA,
        Referer: 'https://www.iesdouyin.com/',
      },
      fetchImpl: input.fetchImpl,
      resolveHostIps: input.resolveHostIps,
      log: input.log,
    })
    parsed = JSON.parse(fetched.buffer.toString('utf8'))
  } catch (err) {
    input.log?.warn?.(
      `[avenlo-qq] Douyin trending fetch blocked/unavailable: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { surfed: false, reason: 'douyin_anticrawl_blocked' }
  }

  if (!isRecord(parsed)) {
    return { surfed: false, reason: 'douyin_anticrawl_blocked' }
  }
  if (typeof parsed.status_code === 'number' && parsed.status_code !== 0) {
    return { surfed: false, reason: 'douyin_anticrawl_blocked' }
  }
  const nestedData = isRecord(parsed.data) ? parsed.data : null
  const wordList = Array.isArray(parsed.word_list)
    ? parsed.word_list
    : (nestedData && Array.isArray(nestedData.word_list) ? nestedData.word_list : [])
  if (wordList.length === 0) {
    return { surfed: false, reason: 'douyin_anticrawl_blocked' }
  }

  const seen = new Set(
    input.surf.listRecentEntries(50)
      .filter(e => e.platform === 'douyin')
      .map(e => e.videoId),
  )

  for (const rawItem of wordList) {
    if (!isRecord(rawItem)) continue
    const word = sliceUtf16Safe(asSqlString(rawItem.word).trim(), 120)
    if (!word) continue
    const rawAweme = asSqlString(rawItem.aweme_id ?? rawItem.group_id).trim()
    const validAwemeId = /^\d{6,24}$/u.test(rawAweme) ? rawAweme : ''
    const sentenceId = asSqlString(rawItem.sentence_id).trim()
    const videoId = sliceUtf16Safe(
      validAwemeId || sentenceId || createHash('sha256').update(word).digest('hex').slice(0, 16),
      64,
    )
    if (!videoId || seen.has(videoId)) continue

    const url = validAwemeId
      ? `https://www.douyin.com/video/${validAwemeId}`
      : `https://www.douyin.com/search/${encodeURIComponent(word)}`
    const hotVal = Number(rawItem.hot_value ?? 0)
    const hotLabel = Number.isFinite(hotVal) && hotVal > 0
      ? `（热度 ${Math.round(hotVal / 10_000)}w）`
      : ''
    const rawDesc = asSqlString(rawItem.sentence_tag ?? rawItem.desc).trim()
    const digest = sliceUtf16Safe(
      rawDesc ? `抖音热榜：${word}${hotLabel} - ${rawDesc}` : `抖音热榜话题：${word}${hotLabel}`,
      320,
    )
    const author = sliceUtf16Safe(asSqlString(rawItem.author ?? rawItem.nickname).trim() || '抖音热榜', 64)
    const tokensUsed = Math.max(10, Math.min(200, Math.ceil((word.length + digest.length) / 2)))
    const entryId = input.surf.recordSurfEntry({
      platform: 'douyin',
      videoId,
      title: word,
      digest,
      author,
      url,
      durationSec: 0,
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      moodTag: 'curious',
      focusState: effectiveFocusState,
      tokensUsed,
      nowMs: input.nowMs,
    })

    let sharedToOwner = false
    if (input.shareToOwner) {
      try {
        if (await input.shareToOwner({ entryId, platform: 'douyin', videoId, title: word, digest, url })) {
          input.surf.markSharedToOwner(entryId)
          sharedToOwner = true
        }
      } catch (err) {
        input.log?.warn?.(
          `[avenlo-qq] Douyin surf owner share skipped: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    return { surfed: true, reason: 'surfed_trending_douyin', entryId, sharedToOwner }
  }

  return { surfed: false, reason: 'no_unseen_douyin_trend' }
}

/** Runtime surf orchestrator encapsulating Bilibili + Douyin manual/idle ticks and owner sharing. */
export interface QqSurfOrchestrator {
  runIdleTickIfEligible(): void
  triggerNow(input?: QqSurfTriggerInput): Promise<SurfTickResult>
  getRuntimeStatus(): { readonly running: boolean; readonly lastSurfAt: number | null; readonly lastReason: string | null }
}

/** Create the runtime surf orchestrator keeping `index.ts` concise while wiring frame watching and Douyin trends. */
export function createQqSurfOrchestrator(deps: {
  readonly surf: CompanionSurfLedger
  readonly memory: QqMemoryAdapter
  readonly chat: QqChatService
  readonly rateLimiter: QqOutboundRateLimiter
  readonly runBiliTick: (opts: {
    readonly manualTrigger?: boolean | undefined
    readonly focusState: AttentionFocusState
    readonly nowMs: number
    readonly shareToOwner: (entry: {
      readonly entryId: number
      readonly videoId: string
      readonly title: string
      readonly digest: string
      readonly url: string
    }) => Promise<boolean>
  }) => Promise<SurfTickResult>
  readonly getClient: () => QqOneBotClient | null
  readonly getFocusState: () => AttentionFocusState
  readonly getBotQq: () => string
  readonly getSelfName: () => string
  readonly getOwnerAddress?: (() => string | null) | undefined
  readonly isSurfEnabled: () => boolean
  readonly isShareToOwnerEnabled: () => boolean
  readonly isSilent: () => boolean
  readonly isDisposed: () => boolean
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly autoShareMinIntervalMs?: number | undefined
  readonly maxAutoSharesPerDay?: number | undefined
  readonly nowMs: () => number
  readonly log?: LoggerLike | undefined
}): QqSurfOrchestrator {
  let surfTickInFlight = false
  let lastSurfAt: number | null = null
  let lastSurfReason: string | null = null
  let lastAutoShareAtMs: number | null = null
  const autoShareTimestampsMs: number[] = []
  const autoShareMinIntervalMs = Math.max(0, Math.trunc(deps.autoShareMinIntervalMs ?? DEFAULT_AUTO_SHARE_MIN_INTERVAL_MS))
  const maxAutoSharesPerDay = Math.max(1, Math.trunc(deps.maxAutoSharesPerDay ?? DEFAULT_MAX_AUTO_SHARES_PER_DAY))

  const shareFindToOwner = async (
    platform: 'bilibili' | 'douyin',
    entry: {
      readonly entryId: number
      readonly videoId: string
      readonly title: string
      readonly digest: string
      readonly url: string
    },
    opts?: { readonly manual?: boolean | undefined },
  ): Promise<boolean> => {
    if (deps.isDisposed() || deps.isSilent() || !deps.isShareToOwnerEnabled()) return false
    const ownerQq = deps.memory.getVerifiedOwnerQqId()
    const client = deps.getClient()
    if (!ownerQq || !client || client.status !== 'connected') return false
    const sentAt = deps.nowMs()
    if (opts?.manual !== true) {
      if (lastAutoShareAtMs !== null && sentAt - lastAutoShareAtMs < autoShareMinIntervalMs) return false
      const dayCutoff = sentAt - 86_400_000
      while (autoShareTimestampsMs.length > 0 && (autoShareTimestampsMs[0] ?? 0) <= dayCutoff) {
        autoShareTimestampsMs.shift()
      }
      if (autoShareTimestampsMs.length >= maxAutoSharesPerDay) return false
    }
    const rate = deps.rateLimiter.tryConsume('owner_main', sentAt)
    if (!rate.allowed) return false
    const ownerAddr = deps.getOwnerAddress?.()?.trim() || ''
    const greetingPrefix = ownerAddr ? `${ownerAddr}，` : ''
    const lead = platform === 'douyin'
      ? `${greetingPrefix}刚逛抖音刷到一个有意思的热点：《${entry.title}》`
      : `${greetingPrefix}刚逛 B 站刷到一个有意思的视频：《${entry.title}》`
    const note = `${lead}\n${entry.url}\n${sliceUtf16Safe(entry.digest, 120)} [旺柴]`
    await client.sendPrivateMsg(ownerQq, buildOutboundMessageSegments(note))
    deps.chat.recordMessage({
      scopeKey: 'owner_main',
      direction: 'out',
      senderId: deps.getBotQq().trim() || 'avenlo',
      senderName: deps.getSelfName() || 'Avenlo',
      text: note,
      createdAt: sentAt,
    })
    if (opts?.manual !== true) {
      lastAutoShareAtMs = sentAt
      autoShareTimestampsMs.push(sentAt)
    }
    return true
  }

  return {
    getRuntimeStatus: () => ({ running: surfTickInFlight, lastSurfAt, lastReason: lastSurfReason }),
    runIdleTickIfEligible(): void {
      if (deps.isDisposed() || surfTickInFlight || !deps.isSurfEnabled() || deps.isSilent()) return
      const focusState = deps.getFocusState()
      const now = deps.nowMs()
      const gate = deps.surf.canSurfNow({ platform: 'bilibili', focusState, dailyTokensCap: DAILY_SURF_TOKENS_CAP, nowMs: now })
      if (!gate.allowed) {
        lastSurfReason = gate.reason
        return
      }
      surfTickInFlight = true
      void deps.runBiliTick({
        focusState,
        nowMs: now,
        shareToOwner: entry => shareFindToOwner('bilibili', entry),
      })
        .then((res) => {
          lastSurfReason = res.reason
          if (res.surfed) lastSurfAt = now
        }, (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          lastSurfReason = `fetch_error:${sliceUtf16Safe(msg, 80)}`
          deps.log?.warn?.(`[avenlo-qq] idle surf tick warning: ${msg}`)
        })
        .finally(() => {
          surfTickInFlight = false
        })
    },
    async triggerNow(input?: QqSurfTriggerInput): Promise<SurfTickResult> {
      if (deps.isDisposed()) return { surfed: false, reason: 'runtime_disposed' }
      if (surfTickInFlight) return { surfed: false, reason: 'already_running' }
      const now = deps.nowMs()
      const focusState = deps.getFocusState()
      const target = input?.platform ?? 'auto'
      surfTickInFlight = true
      try {
        const res = target === 'douyin'
          ? await runDouyinIdleSurfTick({
            surf: deps.surf,
            focusState,
            manualTrigger: true,
            dailyTokensCap: DAILY_SURF_TOKENS_CAP,
            nowMs: now,
            fetchImpl: deps.fetchImpl,
            resolveHostIps: deps.resolveHostIps,
            log: deps.log,
            shareToOwner: entry => shareFindToOwner('douyin', entry, { manual: true }),
          })
          : await deps.runBiliTick({
            manualTrigger: true,
            focusState,
            nowMs: now,
            shareToOwner: entry => shareFindToOwner('bilibili', entry, { manual: true }),
          })
        lastSurfReason = res.reason
        if (res.surfed) lastSurfAt = now
        return res
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        lastSurfReason = `fetch_error:${sliceUtf16Safe(msg, 80)}`
        deps.log?.warn?.(`[avenlo-qq] manual surf trigger warning: ${msg}`)
        return { surfed: false, reason: lastSurfReason }
      } finally {
        surfTickInFlight = false
      }
    },
  }
}

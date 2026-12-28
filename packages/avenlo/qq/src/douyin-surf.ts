/**
 * Read-only Douyin share digest parsing, isolated offscreen anti-crawl fallback,
 * and trending billboard surfing tick.
 *
 * @module packages/avenlo/qq/src/douyin-surf.ts
 */

import { createHash } from 'node:crypto'
import { isAllowedMediaHost, safeFetchMediaBuffer } from './media-guard.ts'
import { abortReasonToError, DOUYIN_HOST_RE, isRecord, raceWithAbortSignal } from './qq-shared-utils.ts'
import {
  asSqlString,
  sliceUtf16Safe,
  type AttentionFocusState,
  type LoggerLike,
} from './types.ts'
import type { CompanionSurfLedger } from './video-surf.ts'

const DOUYIN_TRENDING_URL = 'https://www.iesdouyin.com/web/api/v2/hotsearch/billboard/word/'
const DOUYIN_TRENDING_MAX_BYTES = 1_048_576
const DOUYIN_HTML_MAX_BYTES = 2 * 1024 * 1024
const DOUYIN_MAX_JSON_DEPTH = 16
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

/** Result returned by Bilibili or Douyin idle/manual surfing ticks. */
export interface SurfTickResult {
  readonly surfed: boolean
  readonly reason: string
  readonly entryId?: number | undefined
  readonly sharedToOwner?: boolean | undefined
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
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err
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

/** Structural runtime type guard verifying a host service implements `DouyinOffscreenDriver`. */
export function isDouyinOffscreenDriver(value: unknown): value is DouyinOffscreenDriver {
  return isRecord(value) && typeof value.openIsolated === 'function'
}

function unescapeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&#x27;/giu, "'")
}

function extractBalancedJsonAt(text: string, openIdx: number): Record<string, unknown> | null {
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]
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
        const parsed: unknown = JSON.parse(text.slice(openIdx, i + 1))
        return isRecord(parsed) ? parsed : null
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err
        return null
      }
    }
  }
  return null
}

/**
 * Parse embedded `RENDER_DATA` / `window.__RENDER_DATA__` (URL-encoded or raw JSON) from Douyin HTML.
 * @param html - Raw Douyin share page HTML.
 * @returns Parsed render data object or `null`.
 */
export function extractDouyinRenderData(html: string): Record<string, unknown> | null {
  const scriptMatch = /<script[^>]*\bid=["']RENDER_DATA["'][^>]*>([\s\S]*?)<\/script>/iu.exec(html)
  if (scriptMatch?.[1]) {
    const body = scriptMatch[1].trim()
    const candidates = body.includes('%7B') || body.includes('%22')
      ? [(): string => decodeURIComponent(body), (): string => body]
      : [(): string => body]
    for (const load of candidates) {
      try {
        const decoded = load()
        const parsed: unknown = JSON.parse(decoded)
        if (isRecord(parsed)) return parsed
      } catch (err) {
        if (!(err instanceof SyntaxError) && !(err instanceof URIError)) throw err
      }
    }
  }
  const windowMatch = /__RENDER_DATA__\s*=\s*/u.exec(html)
  if (!windowMatch) return null
  const afterEq = html.slice(windowMatch.index + windowMatch[0].length)
  if (afterEq.startsWith('{')) {
    return extractBalancedJsonAt(afterEq, 0)
  }
  const quoted = /^["']([^"']+)["']/u.exec(afterEq)
  if (quoted?.[1]) {
    try {
      const decoded = quoted[1].includes('%') ? decodeURIComponent(quoted[1]) : quoted[1]
      const parsed: unknown = JSON.parse(decoded)
      return isRecord(parsed) ? parsed : null
    } catch (err) {
      if (!(err instanceof SyntaxError) && !(err instanceof URIError)) throw err
    }
  }
  return null
}

function readMetaPropertyContent(html: string, propertyName: string): string {
  const escaped = propertyName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const reA = new RegExp(`<meta[^>]*\\bproperty=["']${escaped}["'][^>]*\\bcontent=["']([^"']*)["'][^>]*>`, 'iu')
  const reB = new RegExp(`<meta[^>]*\\bcontent=["']([^"']*)["'][^>]*\\bproperty=["']${escaped}["'][^>]*>`, 'iu')
  const raw = reA.exec(html)?.[1] ?? reB.exec(html)?.[1] ?? ''
  return unescapeHtmlEntities(raw).trim()
}

/**
 * Extract a minimal fallback `VideoLinkDigest` from OpenGraph `og:title` / `og:description` meta tags.
 * @param html - Raw Douyin share page HTML.
 * @param fallbackUrl - Resolved HTTPS share URL used to derive a stable video ID.
 * @returns Normalized digest or `null` when both title and description are missing.
 */
export function extractDouyinOgMetaDigest(html: string, fallbackUrl: string): VideoLinkDigest | null {
  const ogTitle = readMetaPropertyContent(html, 'og:title')
  const ogDesc = readMetaPropertyContent(html, 'og:description')
  if (!ogTitle && !ogDesc) return null
  const awemeId = /\/(?:share\/)?video\/(\d{6,24})\b/u.exec(fallbackUrl)?.[1]
    ?? createHash('sha256').update(fallbackUrl).digest('hex').slice(0, 16)
  return {
    platform: 'douyin',
    videoId: sliceUtf16Safe(awemeId, 64),
    title: sliceUtf16Safe(ogTitle || ogDesc || awemeId, 120),
    author: '',
    desc: sliceUtf16Safe(ogDesc || ogTitle, 320),
    durationSec: 0,
  }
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
  signal?: AbortSignal,
): Promise<{ readonly routerData: Record<string, unknown> | null; readonly videoUrl: string | null }> {
  if (signal?.aborted) throw abortReasonToError(signal)
  const parsed = new URL(shareUrl)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !DOUYIN_HOST_RE.test(parsed.hostname)) {
    throw new Error(`Disallowed Douyin URL host: ${parsed.hostname}`)
  }
  const openPromise = driver.openIsolated({ url: parsed.toString(), partition: 'persist:douyin', timeoutMs })
  let handle: Awaited<typeof openPromise>
  if (signal) {
    try {
      handle = await raceWithAbortSignal(signal, openPromise)
    } catch (err) {
      void openPromise.then(
        async (lateHandle) => {
          try {
            await lateHandle.dispose()
          } catch (disposeErr: unknown) {
            console.warn('[avenlo-qq] late Douyin offscreen handle dispose failed:', disposeErr)
          }
        },
        (openErr: unknown) => {
          console.warn('[avenlo-qq] aborted Douyin offscreen open rejected:', openErr)
        },
      )
      throw err
    }
  } else {
    handle = await openPromise
  }
  try {
    const html = signal ? await raceWithAbortSignal(signal, handle.readHtml()) : await handle.readHtml()
    const routerData = extractDouyinRouterData(html)
    const capPromise = handle.captureVideoUrl?.()
    const rawVid = capPromise
      ? (signal ? await raceWithAbortSignal(signal, capPromise) : await capPromise)
      : null
    let videoUrl: string | null = null
    if (rawVid && rawVid.startsWith('https://')) {
      let parsedVid: URL | null = null
      try {
        parsedVid = new URL(rawVid)
      } catch (err) {
        if (!(err instanceof TypeError)) throw err
      }
      if (parsedVid && parsedVid.protocol === 'https:' && !parsedVid.username && !parsedVid.password && isAllowedMediaHost(parsedVid.hostname)) {
        videoUrl = parsedVid.toString()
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

function isFatalOrAbortError(err: unknown): boolean {
  if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) {
    return true
  }
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError'
}

/**
 * Fetch a read-only Douyin share digest via `safeFetchMediaBuffer`, with optional isolated offscreen fallback.
 * @param shareUrl - Allowlisted HTTPS Douyin URL.
 * @param opts - Optional transport hooks, offscreen browser driver, and scoped logger.
 * @returns Normalized Douyin digest or `null`.
 */
export async function fetchDouyinShareDigest(
  shareUrl: string,
  opts?: {
    readonly fetchImpl?: typeof fetch | undefined
    readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
    readonly offscreenDriver?: DouyinOffscreenDriver | undefined
    readonly signal?: AbortSignal | undefined
    readonly log?: LoggerLike | undefined
  },
): Promise<VideoLinkDigest | null> {
  if (opts?.signal?.aborted) throw abortReasonToError(opts.signal)
  let parsed: URL
  try {
    parsed = new URL(shareUrl.trim())
  } catch (err) {
    if (!(err instanceof TypeError)) throw err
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
      signal: opts?.signal,
      log: opts?.log,
    })
    const html = fetched.buffer.toString('utf8')
    const direct = routerDataToDouyinDigest(extractDouyinRouterData(html), fetched.finalUrl)
      ?? routerDataToDouyinDigest(extractDouyinRenderData(html), fetched.finalUrl)
      ?? extractDouyinOgMetaDigest(html, fetched.finalUrl)
    if (direct) return direct
  } catch (err) {
    if (opts?.signal?.aborted || isFatalOrAbortError(err)) throw err
    opts?.log?.warn?.(
      `[avenlo-qq] Douyin direct share fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    if (!opts?.offscreenDriver) return null
  }
  if (opts?.signal?.aborted) throw abortReasonToError(opts.signal)
  if (!opts?.offscreenDriver) return null
  try {
    const resolved = await resolveDouyinViaOffscreenDriver(parsed.toString(), opts.offscreenDriver, 12_000, opts.signal)
    return routerDataToDouyinDigest(resolved.routerData, parsed.toString())
  } catch (err) {
    if (opts.signal?.aborted || isFatalOrAbortError(err)) throw err
    opts.log?.warn?.(
      `[avenlo-qq] Douyin offscreen share fallback failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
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

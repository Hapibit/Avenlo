import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename } from 'node:path'
import { DEFAULT_MEDIA_TIMEOUT_MS, isAllowedMediaHost, safeFetchMediaBuffer } from './media-guard.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import {
  BILI_HOST_RE,
  DOUYIN_HOST_RE,
  isSameOrParentPath,
  sniffImageMime,
  WINDOWS_DEVICE_PREFIX_RE,
  WINDOWS_RESERVED_DEVICE_RE,
} from './qq-shared-utils.ts'
import {
  canHarvestWithinHourlyCap,
  MAX_STICKER_BYTES,
  sanitizeStickerCaption,
  type QqStickerVault,
} from './stickers-store.ts'
import {
  sliceUtf16Safe,
  type DshAttachmentsServiceLike,
  type DshLlmServiceLike,
  type InboundQqMessage,
  type LoggerLike,
  type QqTurnPrincipal,
  type VoiceAsrServiceLike,
} from './types.ts'
import {
  extractUrlFromQqArkJson,
  fetchVideoLinkDigest,
  type CompanionSurfLedger,
  type DouyinOffscreenDriver,
} from './video-surf.ts'
import {
  askVisionModel,
  isImageModalityRejectionError,
  markVisionModelRejected,
  resolveVisionRoute,
  type VisionModelExclusion,
} from './vision-router.ts'
import { MAX_RAW_WAV_BYTES, transcribeInboundQqPtt } from './voice-queue.ts'

export { sniffImageMime } from './qq-shared-utils.ts'

const MAX_RAW_WAV_BASE64_CHARS = Math.ceil((MAX_RAW_WAV_BYTES * 4) / 3) + 64
const MAX_VIDEO_DIGESTS_PER_BATCH = 2
const MAX_DIRECT_IMAGES_PER_TURN = 4
const MAX_HARVESTED_CACHE_ENTRIES = 16
const MAX_HARVESTED_CACHE_CHARS = 32 * 1024 * 1024
const VISION_TIMEOUT_MS = 30_000
const VIDEO_URL_RE = /https:\/\/(?:[a-z0-9-]+\.)?(?:bilibili\.com|b23\.tv|douyin\.com|iesdouyin\.com)[^\s<>"')。，；！？、」』】）]+/giu
const TRAILING_URL_PUNCT_RE = /[.,;:!?)。，；！？、」』】）]+$/u
const BVID_RE = /\b(BV[0-9A-Za-z]{10})\b/gu

/** Bounded true-LRU cache mapping sticker SHA-256 digests to base64 payloads. */
export interface BoundedBase64Cache {
  get(key: string): string | undefined
  set(key: string, value: string): void
  delete(key: string): boolean
  deleteByPrefix(prefix: string): number
  clear(): void
  readonly size: number
  readonly totalChars: number
}

/** Create a bounded true-LRU base64 cache capped by both entry count and cumulative UTF-16 code units.
 * @param maxEntries - Maximum retained entries.
 * @param maxChars - Maximum cumulative UTF-16 code units across all retained entries.
 * @returns `BoundedBase64Cache` instance.
 */
export function createBoundedBase64Cache(
  maxEntries = MAX_HARVESTED_CACHE_ENTRIES,
  maxChars = MAX_HARVESTED_CACHE_CHARS,
): BoundedBase64Cache {
  const entries = new Map<string, string>()
  let totalChars = 0
  return {
    get(key) {
      const val = entries.get(key)
      if (val !== undefined) {
        entries.delete(key)
        entries.set(key, val)
      }
      return val
    },
    set(key, value) {
      const existing = entries.get(key)
      if (existing !== undefined) {
        totalChars -= existing.length
        entries.delete(key)
      }
      if (maxEntries <= 0 || value.length > maxChars) return
      entries.set(key, value)
      totalChars += value.length
      while (entries.size > maxEntries || totalChars > maxChars) {
        const oldest = entries.keys().next()
        if (oldest.done) break
        const removed = entries.get(oldest.value)
        if (removed !== undefined) totalChars -= removed.length
        entries.delete(oldest.value)
      }
    },
    delete(key) {
      const existing = entries.get(key)
      if (existing === undefined) return false
      totalChars -= existing.length
      return entries.delete(key)
    },
    deleteByPrefix(prefix) {
      let removedCount = 0
      for (const [k, v] of [...entries.entries()]) {
        if (!k.startsWith(prefix)) continue
        totalChars -= v.length
        entries.delete(k)
        removedCount += 1
      }
      return removedCount
    },
    clear() {
      entries.clear()
      totalChars = 0
    },
    get size() {
      return entries.size
    },
    get totalChars() {
      return totalChars
    },
  }
}

/** Validated raw image content part ready for multimodal prompt admission. */
export interface RawImageContentPart {
  readonly type: 'image'
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  readonly data: string
}

/** Aggregated output of parallel batch media preprocessing. */
export interface BatchMediaPreprocessResult {
  readonly notes: readonly string[]
  readonly directImageParts: readonly unknown[]
  readonly rawImageParts: readonly RawImageContentPart[]
  readonly hasExternalMedia: boolean
}

function validateChatLinkUrl(rawUrl: string, platform: 'bilibili' | 'douyin', videoId: string): string {
  const trimmed = rawUrl.trim()
  if (URL.canParse(trimmed)) {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password && isAllowedMediaHost(parsed.hostname)) {
      return parsed.toString()
    }
  }
  return platform === 'bilibili'
    ? `https://www.bilibili.com/video/${videoId}`
    : `https://www.douyin.com/video/${videoId}`
}

function extractVideoUrlsFromBatch(batch: readonly InboundQqMessage[]): string[] {
  const found: string[] = []
  const add = (url: string): void => {
    const cleaned = url.trim().replace(TRAILING_URL_PUNCT_RE, '')
    if (cleaned && !found.includes(cleaned) && found.length < MAX_VIDEO_DIGESTS_PER_BATCH) found.push(cleaned)
  }
  for (const msg of batch) {
    for (const seg of msg.segments) {
      if (seg.type === 'json') {
        const extracted = extractUrlFromQqArkJson(seg.data.data)
        if (extracted) add(extracted)
      }
    }
    for (const m of msg.text.matchAll(VIDEO_URL_RE)) add(m[0])
    for (const m of msg.text.matchAll(BVID_RE)) {
      const bvid = m[1]
      if (bvid && !found.some(url => url.includes(bvid))) add(`https://www.bilibili.com/video/${bvid}`)
    }
  }
  return found
}

const MAX_OUTBOUND_OWNER_VIDEO_LINKS = 3
const OUTBOUND_TITLE_HINT_RE = /《([^《》\r\n]{1,100})》/u

function parseOutboundVideoLink(rawUrl: string): {
  readonly platform: 'bilibili' | 'douyin'
  readonly videoId: string
  readonly url: string
  readonly fallbackTitle: string
} | null {
  const cleaned = rawUrl.trim().replace(TRAILING_URL_PUNCT_RE, '')
  if (!cleaned || !URL.canParse(cleaned)) return null
  const parsed = new URL(cleaned)
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !isAllowedMediaHost(parsed.hostname)) {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  const pathAndQuery = `${parsed.pathname}${parsed.search}`
  if (BILI_HOST_RE.test(host)) {
    const bv = /\b(BV[0-9A-Za-z]{10})\b/u.exec(pathAndQuery)?.[1]
    if (bv) {
      return { platform: 'bilibili', videoId: bv, url: `https://www.bilibili.com/video/${bv}`, fallbackTitle: `B 站视频 ${bv}` }
    }
    const av = /\bav(\d+)\b/iu.exec(pathAndQuery)?.[1]
    if (av) {
      return { platform: 'bilibili', videoId: `av${av}`, url: `https://www.bilibili.com/video/av${av}`, fallbackTitle: `B 站视频 av${av}` }
    }
    if (host === 'b23.tv') {
      const slug = /^\/([A-Za-z0-9_-]{4,32})\/?$/u.exec(parsed.pathname)?.[1]
      if (slug) {
        return { platform: 'bilibili', videoId: `b23_${slug}`, url: parsed.toString(), fallbackTitle: `B 站分享 ${slug}` }
      }
    }
    return null
  }
  if (DOUYIN_HOST_RE.test(host)) {
    const awemeId = /\/(?:share\/)?video\/(\d{6,24})\b/u.exec(parsed.pathname)?.[1]
    if (awemeId) {
      return { platform: 'douyin', videoId: awemeId, url: parsed.toString(), fallbackTitle: `抖音视频 ${awemeId}` }
    }
    const searchMatch = /^\/search\/([^/?#]+)\/?$/u.exec(parsed.pathname)?.[1]
    if (searchMatch) {
      let decoded = searchMatch
      try {
        decoded = decodeURIComponent(searchMatch)
      } catch (err) {
        if (!(err instanceof URIError)) throw err
      }
      const word = sliceUtf16Safe(decoded.trim(), 120)
      if (word) {
        const hashId = createHash('sha256').update(word).digest('hex').slice(0, 16)
        return { platform: 'douyin', videoId: hashId, url: parsed.toString(), fallbackTitle: word }
      }
    }
    if (host === 'v.douyin.com') {
      const slug = /^\/([A-Za-z0-9_-]{4,32})\/?$/u.exec(parsed.pathname)?.[1]
      if (slug) {
        return { platform: 'douyin', videoId: `dy_${slug}`, url: parsed.toString(), fallbackTitle: `抖音分享 ${slug}` }
      }
    }
  }
  return null
}

/**
 * Record valid Bilibili/Douyin video links sent outbound to the owner into `companion_surf_log`
 * with 60-minute deduplication and `sharedToOwner: true` so Activity & Friends stays in sync.
 */
export function recordOutboundOwnerVideoLinks(
  surf: CompanionSurfLedger | undefined,
  text: string,
  nowMs: number,
  log?: LoggerLike,
): number {
  if (!surf || !text.trim()) return 0
  const matches = [...text.matchAll(VIDEO_URL_RE)]
  if (matches.length === 0) return 0
  const titleHint = OUTBOUND_TITLE_HINT_RE.exec(text)?.[1]?.trim() ?? ''
  const digestText = sliceUtf16Safe(text.replace(VIDEO_URL_RE, '').replace(/\s+/gu, ' ').trim() || text.trim(), 240)
  const seenKeys = new Set<string>()
  let recorded = 0
  for (const m of matches) {
    if (seenKeys.size >= MAX_OUTBOUND_OWNER_VIDEO_LINKS) break
    const parsed = parseOutboundVideoLink(m[0])
    if (!parsed) continue
    const key = `${parsed.platform}:${parsed.videoId}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    try {
      const rowId = surf.recordChatLinkEntry({
        platform: parsed.platform,
        videoId: parsed.videoId,
        title: titleHint || parsed.fallbackTitle,
        digest: digestText || parsed.fallbackTitle,
        url: parsed.url,
        sharedToOwner: true,
        nowMs,
      })
      if (rowId !== null) recorded += 1
    } catch (err) {
      log?.warn?.(`[avenlo-qq] outbound owner video link log skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return recorded
}

/** Summarize raw image parts via `askVisionModel` as a fallback when the primary reply model lacks image input.
 * @param params - LLM/attachment services, model preference, raw image parts, optional exclusions, and turn signal wrapper.
 * @returns Vision description note lines.
 */
export async function summarizeImagesViaVisionFallback(params: {
  readonly llm: DshLlmServiceLike
  readonly attachments: DshAttachmentsServiceLike
  readonly selection: { readonly provider: string; readonly model: string }
  readonly rawImages: readonly RawImageContentPart[]
  readonly excludeModels?: readonly VisionModelExclusion[] | undefined
  readonly now: () => number
  readonly withTimeout: <T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>
  readonly isCancelled: () => boolean
  readonly log?: LoggerLike | undefined
}): Promise<string[]> {
  if (params.rawImages.length === 0 || params.isCancelled()) return []
  const route = await resolveVisionRoute(
    { llm: params.llm, nowMs: params.now, log: params.log },
    params.selection,
    undefined,
    { excludeModels: params.excludeModels },
  )
  if (!route.supportsImage || params.isCancelled()) {
    if (!route.supportsImage && !params.isCancelled()) {
      params.log?.warn?.(`[avenlo-qq] vision fallback skipped: ${route.reason}`)
    }
    return []
  }
  const settled = await Promise.allSettled(
    params.rawImages.map(img => params.withTimeout(VISION_TIMEOUT_MS, signal => askVisionModel(
      { llm: params.llm, attachments: params.attachments, nowMs: params.now, log: params.log },
      {
        preferred: { ...params.selection, reasoningEffort: 'off' },
        excludeModels: params.excludeModels,
        content: [
          { type: 'text', text: '请准确提取并概括这张图片的关键内容（若是截图、代码、报错或数学公式请保留核心信息）。' },
          img,
        ],
        maxTokens: 512,
        maxOutputChars: 480,
        signal,
      },
    ))),
  )
  const notes: string[] = []
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      const desc = item.value.text.trim()
      if (desc) notes.push(`[图片描述: ${desc}]`)
    } else if (!params.isCancelled()) {
      const errMsg = item.reason instanceof Error ? item.reason.message : String(item.reason)
      if (isImageModalityRejectionError(errMsg)) {
        markVisionModelRejected(route.provider, route.model, { nowMs: params.now(), reason: 'runtime-image-rejected' })
      }
      params.log?.warn?.(`[avenlo-qq] vision fallback skipped: ${errMsg}`)
    }
  }
  return notes
}

/**
 * Preprocess inbound voice PTTs, stickers, images, and video links concurrently with `Promise.allSettled`.
 * Passes raw image parts directly when the active chat model natively supports multimodal images,
 * falling back to `askVisionModel` summaries only when the active model is text-only.
 * @param params - Batch, principal, stores, service handles, and cancellation callbacks.
 * @returns Notes, admitted direct image parts, raw image parts, and external media taint flag.
 */
const PROTOCOL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/u

/**
 * Resolve canonical local audio root directories allowed for OneBot `get_record` file reads.
 * @param stateDir - Optional managed QQ/NapCat state directory.
 * @returns Non-empty list of allowed root paths.
 */
export function resolveAllowedLocalAudioRoots(stateDir?: string): readonly string[] {
  const roots: string[] = []
  const cleanState = stateDir?.trim()
  if (cleanState) roots.push(cleanState)
  const osTmp = tmpdir().trim()
  if (osTmp && !roots.includes(osTmp)) roots.push(osTmp)
  return roots
}

/**
 * Safely read a local NapCat-converted WAV file (blocking Windows NT device prefixes,
 * reserved device names, control characters, protocol schemes, symlinks, non-regular files,
 * canonical root escapes when `allowedRoots` is specified, non-RIFF/WAVE payloads, and files > 16 MiB).
 */
async function readLocalRecordWavBytes(
  rawPath: string,
  opts?: {
    readonly allowedRoots?: readonly string[] | undefined
    readonly log?: LoggerLike | undefined
  },
): Promise<Uint8Array> {
  const log = opts?.log
  const trimmed = rawPath.trim()
  if (!trimmed || /[\x00-\x1f\x7f]/u.test(trimmed)) return new Uint8Array(0)
  if (WINDOWS_DEVICE_PREFIX_RE.test(trimmed) || WINDOWS_RESERVED_DEVICE_RE.test(basename(trimmed))) {
    log?.warn?.('[avenlo-qq] blocked Windows device path for inbound voice record')
    return new Uint8Array(0)
  }
  if (!WINDOWS_DRIVE_PATH_RE.test(trimmed) && PROTOCOL_SCHEME_RE.test(trimmed)) {
    return new Uint8Array(0)
  }
  try {
    const preStat = await lstat(trimmed)
    if (preStat.isSymbolicLink() || !preStat.isFile() || preStat.size <= 0 || preStat.size > MAX_RAW_WAV_BYTES) {
      log?.warn?.('[avenlo-qq] rejected unsafe/oversized local voice record file')
      return new Uint8Array(0)
    }
    const canonicalPath = await realpath(trimmed)
    if (
      WINDOWS_DEVICE_PREFIX_RE.test(canonicalPath)
      || WINDOWS_RESERVED_DEVICE_RE.test(basename(canonicalPath))
    ) {
      log?.warn?.('[avenlo-qq] blocked canonical Windows device path for inbound voice record')
      return new Uint8Array(0)
    }
    const allowedRoots = opts?.allowedRoots?.map(root => root.trim()).filter(Boolean) ?? []
    if (allowedRoots.length === 0) {
      log?.warn?.('[avenlo-qq] blocked local voice record: no allowedLocalAudioRoots configured')
      return new Uint8Array(0)
    }
    let contained = false
    for (const cleanRoot of allowedRoots) {
      try {
        const canonicalRoot = await realpath(cleanRoot)
        if (isSameOrParentPath(canonicalRoot, canonicalPath)) {
          contained = true
          break
        }
      } catch (err) {
        const code = err instanceof Error && 'code' in err ? err.code : undefined
        if (code !== 'ENOENT' && code !== 'ENOTDIR') {
          log?.warn?.(`[avenlo-qq] allowedLocalAudioRoots realpath skipped: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
    if (!contained) {
      log?.warn?.('[avenlo-qq] blocked local voice record outside allowed audio roots')
      return new Uint8Array(0)
    }
    const openFlags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0)
    const handle = await open(canonicalPath, openFlags)
    try {
      const fdStat = await handle.stat()
      if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.size > MAX_RAW_WAV_BYTES) {
        return new Uint8Array(0)
      }
      if (preStat.ino !== 0 && (fdStat.ino !== preStat.ino || fdStat.dev !== preStat.dev)) {
        log?.warn?.('[avenlo-qq] rejected local voice record replaced between stat and open')
        return new Uint8Array(0)
      }
      const buf = Buffer.allocUnsafe(fdStat.size)
      let offset = 0
      while (offset < fdStat.size) {
        const { bytesRead } = await handle.read(buf, offset, fdStat.size - offset, offset)
        if (bytesRead === 0) break
        offset += bytesRead
      }
      const data = offset === fdStat.size ? buf : buf.subarray(0, offset)
      if (
        data.length < 12
        || data.subarray(0, 4).toString('ascii') !== 'RIFF'
        || data.subarray(8, 12).toString('ascii') !== 'WAVE'
      ) {
        log?.warn?.('[avenlo-qq] rejected local voice record: missing RIFF/WAVE header')
        return new Uint8Array(0)
      }
      return new Uint8Array(data)
    } finally {
      await handle.close()
    }
  } catch (err) {
    log?.warn?.(`[avenlo-qq] local voice record read skipped: ${err instanceof Error ? err.message : String(err)}`)
    return new Uint8Array(0)
  }
}

export async function preprocessBatchMedia(params: {
  readonly batch: readonly InboundQqMessage[]
  readonly principal: QqTurnPrincipal
  readonly client: QqOneBotClient | null
  readonly llm: DshLlmServiceLike | undefined
  readonly attachments: DshAttachmentsServiceLike | undefined
  readonly voiceAsr: VoiceAsrServiceLike | undefined
  readonly stickers: QqStickerVault
  readonly surf: CompanionSurfLedger
  readonly selection: { readonly provider: string; readonly model: string }
  readonly recentHarvestMs: number[]
  readonly harvestedBase64BySha: BoundedBase64Cache
  readonly now: () => number
  readonly withTimeout: <T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>
  readonly isCancelled: () => boolean
  readonly getBiliCookie?: (() => string | null) | undefined
  readonly getDouyinOffscreenDriver?: (() => DouyinOffscreenDriver | null | undefined) | undefined
  readonly allowedLocalAudioRoots?: readonly string[] | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly log?: LoggerLike | undefined
}): Promise<BatchMediaPreprocessResult> {
  const { batch, principal, client, llm, attachments, voiceAsr, now, isCancelled, log } = params
  const notes: string[] = []
  const pttTasks: Array<() => Promise<string | null>> = []
  const stickerFetchTasks: Array<{ readonly url: string; readonly summary: string }> = []
  const imageFetchUrls: string[] = []

  for (const msg of batch) {
    for (const seg of msg.segments) {
      if (seg.type === 'record') {
        const messageId = msg.messageId
        const recordFile = seg.data.file
        pttTasks.push(async () => {
          if (isCancelled()) return null
          const ptt = await params.withTimeout(
            DEFAULT_MEDIA_TIMEOUT_MS,
            signal => transcribeInboundQqPtt({
              messageId,
              signal,
              fetchNativePttText: client ? (id, sig) => client.fetchPttText(id, sig) : undefined,
              loadDecodedWavBytes: client
                ? async (sig) => {
                  const rec = await client.getRecord(recordFile, 'wav', sig)
                  if (rec?.base64) {
                    if (rec.base64.length > MAX_RAW_WAV_BASE64_CHARS) return new Uint8Array(0)
                    return Uint8Array.from(Buffer.from(rec.base64, 'base64'))
                  }
                  if (rec?.file) {
                    const localBytes = await readLocalRecordWavBytes(rec.file, {
                      allowedRoots: params.allowedLocalAudioRoots,
                      log,
                    })
                    if (localBytes.byteLength > 0) return localBytes
                  }
                  const recordUrl = rec?.url?.trim() ?? ''
                  if (recordUrl && /^https?:/iu.test(recordUrl)) {
                    try {
                      const fetched = await safeFetchMediaBuffer(recordUrl, {
                        maxBytes: MAX_RAW_WAV_BYTES,
                        fetchImpl: params.fetchImpl,
                        resolveHostIps: params.resolveHostIps,
                        signal: sig,
                        log,
                      })
                      return new Uint8Array(fetched.buffer)
                    } catch (err) {
                      if (sig?.aborted) throw err
                      log?.warn?.(`[avenlo-qq] voice record URL fallback skipped: ${err instanceof Error ? err.message : String(err)}`)
                    }
                  }
                  return new Uint8Array(0)
                }
                : undefined,
              voiceAsr,
              log,
            }),
          )
          return ptt.ok ? `[语音转文字: ${sliceUtf16Safe(ptt.text, 240)}]` : null
        })
      } else if (seg.type === 'mface') {
        notes.push(`[表情包: ${sliceUtf16Safe(seg.data.summary || '商城表情', 48)}]`)
      } else if (seg.type === 'image' && seg.data.url) {
        const isSticker = seg.data.sub_type === 1 || Boolean(seg.data.emoji_id)
        if (isSticker) {
          stickerFetchTasks.push({ url: seg.data.url, summary: seg.data.summary || '聊图表情' })
        } else if (imageFetchUrls.length < MAX_DIRECT_IMAGES_PER_TURN) {
          imageFetchUrls.push(seg.data.url)
        }
      }
    }
  }

  const videoUrls = extractVideoUrlsFromBatch(batch)

  const [pttSettled, stickerSettled, imageSettled, videoSettled] = await Promise.all([
    Promise.allSettled(pttTasks.map(task => task())),
    Promise.allSettled(
      stickerFetchTasks.map(async (item) => {
        if (isCancelled()) return null
        const fetched = await params.withTimeout(
          DEFAULT_MEDIA_TIMEOUT_MS,
          signal => safeFetchMediaBuffer(item.url, {
            maxBytes: MAX_STICKER_BYTES,
            fetchImpl: params.fetchImpl,
            resolveHostIps: params.resolveHostIps,
            signal,
            log,
          }),
        )
        return { buffer: fetched.buffer, summary: item.summary }
      }),
    ),
    Promise.allSettled(
      imageFetchUrls.map(async (url) => {
        if (isCancelled()) return null
        const fetched = await params.withTimeout(
          DEFAULT_MEDIA_TIMEOUT_MS,
          signal => safeFetchMediaBuffer(url, {
            maxBytes: 10 * 1024 * 1024,
            fetchImpl: params.fetchImpl,
            resolveHostIps: params.resolveHostIps,
            signal,
            log,
          }),
        )
        const mime = sniffImageMime(fetched.buffer)
        if (!mime) {
          log?.warn?.('[avenlo-qq] image preprocess skipped: unrecognized image bytes')
          return null
        }
        return {
          type: 'image' as const,
          mediaType: mime,
          data: fetched.buffer.toString('base64'),
        }
      }),
    ),
    Promise.allSettled(
      videoUrls.map(async (url) => {
        if (isCancelled()) return null
        const t = now()
        const digest = await params.withTimeout(
          DEFAULT_MEDIA_TIMEOUT_MS,
          signal => fetchVideoLinkDigest(url, {
            surf: params.surf,
            nowMs: t,
            getBiliCookie: params.getBiliCookie,
            offscreenDriver: params.getDouyinOffscreenDriver?.() ?? undefined,
            fetchImpl: params.fetchImpl,
            resolveHostIps: params.resolveHostIps,
            signal,
            log,
          }),
        )
        if (!digest || isCancelled()) return null
        try {
          const validUrl = validateChatLinkUrl(url, digest.platform, digest.videoId)
          const summaryBody = sliceUtf16Safe(
            digest.author && digest.desc
              ? `${digest.author}: ${digest.desc}`
              : digest.desc || digest.author || digest.title,
            320,
          )
          params.surf.recordChatLinkEntry({
            platform: digest.platform,
            videoId: digest.videoId,
            title: digest.title || digest.videoId,
            digest: summaryBody,
            author: digest.author,
            url: validUrl,
            durationSec: digest.durationSec,
            nowMs: t,
          })
        } catch (err) {
          log?.warn?.(`[avenlo-qq] chat video link surf log skipped: ${err instanceof Error ? err.message : String(err)}`)
        }
        const desc = digest.desc ? ` - ${sliceUtf16Safe(digest.desc, 180)}` : ''
        const author = digest.author ? ` (${sliceUtf16Safe(digest.author, 32)})` : ''
        return `[视频摘要: ${sliceUtf16Safe(digest.title, 80)}${author}${desc}]`
      }),
    ),
  ])

  for (const res of pttSettled) {
    if (res.status === 'fulfilled' && res.value) notes.push(res.value)
    else if (res.status === 'rejected' && !isCancelled()) {
      log?.warn?.(`[avenlo-qq] PTT transcribe skipped: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`)
    }
  }

  for (const res of stickerSettled) {
    if (isCancelled()) break
    if (res.status === 'rejected') {
      log?.warn?.(`[avenlo-qq] sticker fetch skipped: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`)
      continue
    }
    const fetched = res.value
    if (!fetched) continue
    const t = now()
    const cutoff = t - 3_600_000
    while (params.recentHarvestMs.length > 0 && (params.recentHarvestMs[0] ?? 0) <= cutoff) params.recentHarvestMs.shift()
    if (!canHarvestWithinHourlyCap(params.recentHarvestMs, t)) continue
    try {
      const row = params.stickers.admitSticker({
        bytes: fetched.buffer,
        sourceKind: 'harvested',
        scopeKey: principal.scopeKey,
        visibility: 'private_scope',
        caption: fetched.summary,
        tags: [],
        nowMs: t,
      })
      params.recentHarvestMs.push(t)
      if (row.id > 0) {
        params.harvestedBase64BySha.set(`${principal.scopeKey}::${row.sha256}`, fetched.buffer.toString('base64'))
      }
      const noteCaption = (row.visibility === 'shared' || row.scope_key === principal.scopeKey)
        ? (row.caption || sanitizeStickerCaption(fetched.summary) || '聊图表情')
        : (sanitizeStickerCaption(fetched.summary) || '聊图表情')
      notes.push(`[已收藏表情: ${noteCaption}]`)
    } catch (err) {
      log?.warn?.(`[avenlo-qq] sticker harvest skipped: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  for (const res of videoSettled) {
    if (res.status === 'fulfilled' && res.value) notes.push(res.value)
    else if (res.status === 'rejected' && !isCancelled()) {
      log?.warn?.(`[avenlo-qq] video digest skipped: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`)
    }
  }

  const rawImageParts: RawImageContentPart[] = []
  for (const res of imageSettled) {
    if (res.status === 'fulfilled' && res.value) rawImageParts.push(res.value)
    else if (res.status === 'rejected' && !isCancelled()) {
      log?.warn?.(`[avenlo-qq] image preprocess skipped: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`)
    }
  }

  let directImageParts: readonly unknown[] = []
  if (rawImageParts.length > 0 && llm && attachments && !isCancelled()) {
    const route = await resolveVisionRoute({ llm, nowMs: now, log }, params.selection)
    if (isCancelled()) {
      return { notes, directImageParts: [], rawImageParts, hasExternalMedia: true }
    }
    if (!route.fellBackFromTextOnly && route.supportsImage) {
      try {
        directImageParts = await attachments.admitPromptContent(rawImageParts)
      } catch (err) {
        directImageParts = []
        if (!isCancelled()) {
          log?.warn?.(
            `[avenlo-qq] direct image admission skipped: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    } else if (route.supportsImage) {
      const fallbackNotes = await summarizeImagesViaVisionFallback({
        llm,
        attachments,
        selection: params.selection,
        rawImages: rawImageParts,
        now,
        withTimeout: params.withTimeout,
        isCancelled,
        log,
      })
      notes.push(...fallbackNotes)
    } else {
      log?.warn?.(`[avenlo-qq] image summarization skipped: ${route.reason}`)
    }
  }

  return {
    notes,
    directImageParts,
    rawImageParts,
    hasExternalMedia: notes.length > 0 || directImageParts.length > 0,
  }
}

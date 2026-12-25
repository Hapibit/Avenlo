/**
 * Bilibili `videoshot` sprite-sheet frame watching (with dynamic vision model impression),
 * read-only Douyin hot/trending surfing, and runtime surf orchestration.
 *
 * @module packages/avenlo/qq/src/bili-frame-watcher.ts
 */

import {
  cropBiliSpriteTile,
  type CropImageTileFn,
} from './bili-sprite-crop.ts'
import {
  extractDouyinOgMetaDigest,
  extractDouyinRenderData,
  extractDouyinRouterData,
  fetchDouyinShareDigest,
  isDouyinOffscreenDriver,
  resolveDouyinViaOffscreenDriver,
  runDouyinIdleSurfTick,
  type DouyinOffscreenDriver,
  type SurfTickResult,
  type VideoLinkDigest,
} from './douyin-surf.ts'
import { isAllowedMediaHost, safeFetchMediaBuffer } from './media-guard.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import type { QqChatService } from './qq-chat-service.ts'
import type { CompanionLiveContext, QqOutboundRateLimiter } from './qq-humanize.ts'
import { buildOutboundMessageSegments } from './qq-onebot-codec.ts'
import { DEFAULT_PROACTIVE_REACHOUT_CONFIG, isInQuietHours } from './qq-proactive-reachout.ts'
import { BILI_API_MAX_BYTES, isRecord, sniffImageMime } from './qq-shared-utils.ts'
import {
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

export {
  extractDouyinOgMetaDigest,
  extractDouyinRenderData,
  extractDouyinRouterData,
  fetchDouyinShareDigest,
  isDouyinOffscreenDriver,
  resolveDouyinViaOffscreenDriver,
  runDouyinIdleSurfTick,
  type CropImageTileFn,
  type DouyinOffscreenDriver,
  type SurfTickResult,
  type VideoLinkDigest,
}

const BILI_SPRITE_MAX_BYTES = 2 * 1024 * 1024
const BILI_FRAME_VISION_TIMEOUT_MS = 45_000
const MAX_SPRITE_SHEETS = 2
const DEFAULT_AUTO_SHARE_MIN_INTERVAL_MS = 2 * 60 * 60_000
const DEFAULT_MAX_AUTO_SHARES_PER_DAY = 4

/** Bilibili API risk-control error codes that trigger 24-hour surfing backoff. */
export const BILI_RISK_CODES: ReadonlySet<number> = new Set([10031, 12051, 12015, -352, -412])

/** Map a Bilibili HTTP transport error (such as `Media HTTP 412`) to its canonical Bilibili risk-control code. */
export function extractBiliHttpRiskCode(err: unknown): number | undefined {
  const msg = err instanceof Error ? err.message : String(err)
  return /\bMedia HTTP 412\b/u.test(msg) ? -412 : undefined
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

/** Result returned by `watchBiliVideoFrames` describing watch depth, sampled frames, watch impression, and optional Bilibili risk code. */
export interface BiliFrameWatchResult {
  readonly watchMode: QqSurfWatchMode
  readonly framesSampled: number
  readonly frameTimestampsSec: readonly number[]
  readonly digest: string
  readonly tokensUsed: number
  readonly riskCode?: number | undefined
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
  readonly cropImageTile?: CropImageTileFn | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly signal?: AbortSignal | undefined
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
  let riskCode: number | undefined
  try {
    const shotUrl = `https://api.bilibili.com/x/player/videoshot?bvid=${encodeURIComponent(cleanBvid)}&index=1`
    const fetched = await safeFetchMediaBuffer(shotUrl, {
      maxBytes: BILI_API_MAX_BYTES,
      headers,
      fetchImpl: input.fetchImpl,
      resolveHostIps: input.resolveHostIps,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      log: input.log,
    })
    const parsed: unknown = JSON.parse(fetched.buffer.toString('utf8'))
    if (isRecord(parsed)) {
      if (typeof parsed.code === 'number' && BILI_RISK_CODES.has(parsed.code)) {
        riskCode = parsed.code
      } else if ((parsed.code === undefined || parsed.code === 0) && isRecord(parsed.data)) {
        meta = parseVideoshotMeta(parsed.data)
      }
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    input.log?.warn?.(
      `[avenlo-qq] Bilibili videoshot fetch degraded to metadata_only: ${errMsg}`,
    )
    const httpRiskCode = extractBiliHttpRiskCode(err)
    return {
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      digest: fallbackDigest,
      tokensUsed: metadataTokens,
      ...(httpRiskCode !== undefined ? { riskCode: httpRiskCode } : {}),
    }
  }

  if (!meta) {
    return {
      watchMode: 'metadata_only',
      framesSampled: 0,
      frameTimestampsSec: [],
      digest: fallbackDigest,
      tokensUsed: metadataTokens,
      ...(riskCode !== undefined ? { riskCode } : {}),
    }
  }

  const uniqueSheetUrls: string[] = []
  const locatedTiles: Array<{ readonly tile: BiliVideoshotTile; readonly ts: number }> = []
  const sampledTimestamps: number[] = []
  for (const ts of timestamps) {
    const tile = locateBiliVideoshotTile(meta, ts)
    if (!tile) continue
    if (!uniqueSheetUrls.includes(tile.sheetUrl)) {
      if (uniqueSheetUrls.length >= MAX_SPRITE_SHEETS) continue
      uniqueSheetUrls.push(tile.sheetUrl)
    }
    sampledTimestamps.push(ts)
    locatedTiles.push({ tile, ts })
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

  const sheetBuffersByUrl = new Map<string, Buffer>()
  for (const sheetUrl of uniqueSheetUrls) {
    try {
      const sheetRes = await safeFetchMediaBuffer(sheetUrl, {
        maxBytes: BILI_SPRITE_MAX_BYTES,
        headers: { Referer: 'https://www.bilibili.com/' },
        fetchImpl: input.fetchImpl,
        resolveHostIps: input.resolveHostIps,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
        log: input.log,
      })
      const mime = sniffImageMime(sheetRes.buffer)
      if (mime) {
        sheetBuffersByUrl.set(sheetUrl, sheetRes.buffer)
      }
    } catch (err) {
      input.log?.warn?.(
        `[avenlo-qq] Bilibili sprite sheet fetch skipped: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  type VisionImagePart = {
    readonly type: 'image'
    readonly mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
    readonly data: string
  }
  const croppedParts: VisionImagePart[] = []
  const croppedTimestamps: number[] = []
  for (const item of locatedTiles) {
    const sheetBuf = sheetBuffersByUrl.get(item.tile.sheetUrl)
    if (!sheetBuf) continue
    const cropped = await cropBiliSpriteTile(sheetBuf, item.tile, input.cropImageTile, input.log)
    if (!cropped) continue
    const mime = sniffImageMime(cropped)
    if (!mime) continue
    croppedParts.push({ type: 'image', mediaType: mime, data: cropped.toString('base64') })
    croppedTimestamps.push(item.ts)
  }

  const usingCroppedTiles = croppedParts.length > 0
  const fallbackSheetParts: VisionImagePart[] = []
  if (!usingCroppedTiles) {
    for (const buf of sheetBuffersByUrl.values()) {
      const mime = sniffImageMime(buf)
      if (mime) fallbackSheetParts.push({ type: 'image', mediaType: mime, data: buf.toString('base64') })
    }
  }
  const imageParts = usingCroppedTiles ? croppedParts : fallbackSheetParts
  const effectiveTimestamps = usingCroppedTiles ? croppedTimestamps : sampledTimestamps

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
        const tsSummary = effectiveTimestamps.map(sec => `${sec}s`).join('、')
        const framingClause = usingCroppedTiles
          ? `，这是按 ${tsSummary} 逐帧裁切出的画面截图。`
          : `，这是视频的完整缩略图拼图网格（未逐帧裁切；参考时间点约为 ${tsSummary}，请勿将整张网格误认为单帧时间戳）。`
        const prompt = [
          `你刚刚在 B 站看完了《${sliceUtf16Safe(input.title, 80)}》`,
          input.author ? `（UP主：${sliceUtf16Safe(input.author, 32)}）` : '',
          framingClause,
          '请用自然、生动的中文第一人称观后感概括你实际看到的画面内容与亮点，控制在 180 字以内，不要编造未出现的细节。',
        ].join('')
        const timeoutSignal = AbortSignal.timeout(BILI_FRAME_VISION_TIMEOUT_MS)
        const visionSignal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal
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
            signal: visionSignal,
          },
        )
        const impression = answer.text.trim()
        if (answer.route.supportsImage && impression.length > 0) {
          return {
            watchMode: 'frames_vision',
            framesSampled: effectiveTimestamps.length,
            frameTimestampsSec: effectiveTimestamps,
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
    framesSampled: effectiveTimestamps.length,
    frameTimestampsSec: effectiveTimestamps,
    digest: fallbackDigest,
    tokensUsed: metadataTokens,
  }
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
  readonly runDouyinTick?: ((opts: {
    readonly manualTrigger?: boolean | undefined
    readonly focusState: AttentionFocusState
    readonly nowMs: number
    readonly shareToOwner: (entry: {
      readonly entryId: number
      readonly platform: 'bilibili' | 'douyin'
      readonly videoId: string
      readonly title: string
      readonly digest: string
      readonly url: string
    }) => Promise<boolean>
  }) => Promise<SurfTickResult>) | undefined
  readonly idlePlatforms?: readonly ('bilibili' | 'douyin')[] | undefined
  readonly getClient: () => QqOneBotClient | null
  readonly getFocusState: () => AttentionFocusState
  readonly getBotQq: () => string
  readonly getSelfName: () => string
  readonly getOwnerAddress?: (() => string | null) | undefined
  readonly getCompanionContext?: (() => CompanionLiveContext | null) | undefined
  readonly getQuietHours?: (() => { readonly quietStartHour: number; readonly quietEndHour: number }) | undefined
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
  let nextIdlePlatformIdx = 0
  const autoShareTimestampsMs: number[] = []
  const idlePlatforms: readonly ('bilibili' | 'douyin')[] = deps.idlePlatforms && deps.idlePlatforms.length > 0
    ? deps.idlePlatforms
    : ['bilibili', 'douyin']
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
      const quiet = deps.getQuietHours?.() ?? DEFAULT_PROACTIVE_REACHOUT_CONFIG
      if (isInQuietHours(sentAt, quiet.quietStartHour, quiet.quietEndHour)) return false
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
    const companion = deps.getCompanionContext?.() ?? null
    const playfulness = companion?.playfulness
    const cute = companion?.cute
    const isCalm = playfulness !== undefined && playfulness < 40
    const isPlayful = (playfulness !== undefined && playfulness >= 65) || (cute !== undefined && cute >= 2)
    const lead = platform === 'douyin'
      ? (isCalm
        ? `${greetingPrefix}刚在抖音看到一个还不错的热点：《${entry.title}》`
        : isPlayful
          ? `${greetingPrefix}刚逛抖音刷到一个超有意思的热点：《${entry.title}》`
          : `${greetingPrefix}刚逛抖音刷到一个有意思的热点：《${entry.title}》`)
      : (isCalm
        ? `${greetingPrefix}刚在 B 站看到一个还不错的视频：《${entry.title}》`
        : isPlayful
          ? `${greetingPrefix}刚逛 B 站刷到一个超有意思的视频：《${entry.title}》`
          : `${greetingPrefix}刚逛 B 站刷到一个有意思的视频：《${entry.title}》`)
    const tailTag = isPlayful ? ' [旺柴]' : ''
    const note = `${lead}\n${entry.url}\n${sliceUtf16Safe(entry.digest, 120)}${tailTag}`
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
      let chosenPlatform: 'bilibili' | 'douyin' | null = null
      let lastBlockedReason = 'idle_window_closed'
      const count = idlePlatforms.length
      for (let offset = 0; offset < count; offset += 1) {
        const idx = (nextIdlePlatformIdx + offset) % count
        const candidate = idlePlatforms[idx]
        if (!candidate) continue
        const gate = deps.surf.canSurfNow({ platform: candidate, focusState, dailyTokensCap: DAILY_SURF_TOKENS_CAP, nowMs: now })
        if (gate.allowed) {
          chosenPlatform = candidate
          nextIdlePlatformIdx = (idx + 1) % count
          break
        }
        lastBlockedReason = gate.reason
      }
      if (!chosenPlatform) {
        lastSurfReason = lastBlockedReason
        return
      }
      surfTickInFlight = true
      const taskPromise = chosenPlatform === 'douyin'
        ? (deps.runDouyinTick
          ? deps.runDouyinTick({
            focusState,
            nowMs: now,
            shareToOwner: entry => shareFindToOwner('douyin', entry),
          })
          : runDouyinIdleSurfTick({
            surf: deps.surf,
            focusState,
            dailyTokensCap: DAILY_SURF_TOKENS_CAP,
            nowMs: now,
            fetchImpl: deps.fetchImpl,
            resolveHostIps: deps.resolveHostIps,
            log: deps.log,
            shareToOwner: entry => shareFindToOwner('douyin', entry),
          }))
        : deps.runBiliTick({
          focusState,
          nowMs: now,
          shareToOwner: entry => shareFindToOwner('bilibili', entry),
        })
      void taskPromise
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
          ? await (deps.runDouyinTick
            ? deps.runDouyinTick({
              manualTrigger: true,
              focusState,
              nowMs: now,
              shareToOwner: entry => shareFindToOwner('douyin', entry, { manual: true }),
            })
            : runDouyinIdleSurfTick({
              surf: deps.surf,
              focusState,
              manualTrigger: true,
              dailyTokensCap: DAILY_SURF_TOKENS_CAP,
              nowMs: now,
              fetchImpl: deps.fetchImpl,
              resolveHostIps: deps.resolveHostIps,
              log: deps.log,
              shareToOwner: entry => shareFindToOwner('douyin', entry, { manual: true }),
            }))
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

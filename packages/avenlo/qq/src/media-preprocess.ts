import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename } from 'node:path'
import { DEFAULT_MEDIA_TIMEOUT_MS, safeFetchMediaBuffer } from './media-guard.ts'
import type { QqOneBotClient } from './onebot-client.ts'
import {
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
  askVisionModel,
  isImageModalityRejectionError,
  markVisionModelRejected,
  resolveVisionRoute,
  type VisionModelExclusion,
} from './vision-router.ts'
import { MAX_RAW_WAV_BYTES, transcribeInboundQqPtt } from './voice-queue.ts'

export { sniffImageMime } from './qq-shared-utils.ts'

const MAX_RAW_WAV_BASE64_CHARS = Math.ceil((MAX_RAW_WAV_BYTES * 4) / 3) + 64
const MAX_DIRECT_IMAGES_PER_TURN = 4
const MAX_HARVESTED_CACHE_ENTRIES = 16
const MAX_HARVESTED_CACHE_CHARS = 32 * 1024 * 1024
const VISION_TIMEOUT_MS = 30_000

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
  readonly voiceTranscriptsByMessageId?: ReadonlyMap<string, string> | undefined
}

/** Output of transcribing inbound QQ `record` (voice PTT) segments across a batch. */
export interface BatchVoiceTranscribeResult {
  readonly transcriptsByMessageId: ReadonlyMap<string, string>
  readonly notes: readonly string[]
}

/**
 * Transcribe inbound QQ `record` (PTT voice) segments across a batch via NapCat native PTT text
 * or local `voiceAsr` fallback, returning per-message transcripts and prompt-ready notes.
 * @param params - Batch, OneBot client, voice ASR service, allowed audio roots, and timeout/cancel hooks.
 * @returns Per-message transcript map and formatted `[语音转文字: ...]` notes.
 */
export async function transcribeBatchVoiceRecords(params: {
  readonly batch: readonly InboundQqMessage[]
  readonly client: QqOneBotClient | null
  readonly voiceAsr: VoiceAsrServiceLike | undefined
  readonly allowedLocalAudioRoots?: readonly string[] | undefined
  readonly withTimeout: <T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>
  readonly isCancelled: () => boolean
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly preTranscribedByMessageId?: ReadonlyMap<string, string> | undefined
  readonly log?: LoggerLike | undefined
}): Promise<BatchVoiceTranscribeResult> {
  const { batch, client, voiceAsr, isCancelled, log, preTranscribedByMessageId } = params
  const transcriptsByMessageId = new Map<string, string>()
  const notes: string[] = []
  const tasks: Array<() => Promise<{ readonly messageId: string; readonly text: string } | null>> = []

  for (const msg of batch) {
    const hasRecord = msg.segments.some(seg => seg.type === 'record')
    if (!hasRecord) continue
    const pre = preTranscribedByMessageId?.get(msg.messageId)?.trim()
    if (pre) {
      transcriptsByMessageId.set(msg.messageId, pre)
      notes.push(`[语音转文字: ${sliceUtf16Safe(pre, 240)}]`)
      continue
    }
    for (const seg of msg.segments) {
      if (seg.type !== 'record') continue
      const messageId = msg.messageId
      const recordFile = seg.data.file
      tasks.push(async () => {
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
        const text = ptt.ok ? sliceUtf16Safe(ptt.text.trim(), 240) : ''
        return text ? { messageId, text } : null
      })
    }
  }

  if (tasks.length > 0) {
    const settled = await Promise.allSettled(tasks.map(task => task()))
    for (const res of settled) {
      if (res.status === 'fulfilled' && res.value) {
        const prev = transcriptsByMessageId.get(res.value.messageId)
        transcriptsByMessageId.set(res.value.messageId, prev ? `${prev}\n${res.value.text}` : res.value.text)
        notes.push(`[语音转文字: ${res.value.text}]`)
      } else if (res.status === 'rejected' && !isCancelled()) {
        log?.warn?.(`[avenlo-qq] PTT transcribe skipped: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`)
      }
    }
  }

  return { transcriptsByMessageId, notes }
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
  readonly selection: { readonly provider: string; readonly model: string }
  readonly recentHarvestMs: number[]
  readonly harvestedBase64BySha: BoundedBase64Cache
  readonly now: () => number
  readonly withTimeout: <T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>
  readonly isCancelled: () => boolean
  readonly allowedLocalAudioRoots?: readonly string[] | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly resolveHostIps?: ((hostname: string) => Promise<readonly string[]>) | undefined
  readonly preTranscribedVoiceByMessageId?: ReadonlyMap<string, string> | undefined
  readonly log?: LoggerLike | undefined
}): Promise<BatchMediaPreprocessResult> {
  const { batch, principal, client, llm, attachments, voiceAsr, now, isCancelled, log } = params
  const notes: string[] = []
  const stickerFetchTasks: Array<{ readonly url: string; readonly summary: string }> = []
  const imageFetchUrls: string[] = []

  for (const msg of batch) {
    for (const seg of msg.segments) {
      if (seg.type === 'mface') {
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

  const [voiceResult, stickerSettled, imageSettled] = await Promise.all([
    transcribeBatchVoiceRecords({
      batch,
      client,
      voiceAsr,
      allowedLocalAudioRoots: params.allowedLocalAudioRoots,
      withTimeout: params.withTimeout,
      isCancelled,
      fetchImpl: params.fetchImpl,
      resolveHostIps: params.resolveHostIps,
      preTranscribedByMessageId: params.preTranscribedVoiceByMessageId,
      log,
    }),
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
  ])

  notes.push(...voiceResult.notes)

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
    voiceTranscriptsByMessageId: voiceResult.transcriptsByMessageId,
  }
}

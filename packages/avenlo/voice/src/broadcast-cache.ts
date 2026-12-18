import { createHash, createHmac } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ensureHmacCacheKey, isMissingFileError, unlinkIfPresent, writeBoundedCacheFile } from './host-utils.js'
import { dshHomeDir } from './settings.js'

const MAX_PCM_BYTES = 2_400_000
const MAX_MEMORY_ENTRIES = 24
const MAX_MEMORY_BYTES = 8 * 1024 * 1024
const MAX_DISK_FILES = 32
const MAX_DISK_BYTES = 16 * 1024 * 1024
const MAX_DISK_TEXT_CHARS = 120
const MAX_DISK_TEXT_BYTES = 360

/** 播报短句缓存键输入；实际键与磁盘文件名均使用不可逆哈希，绝不落盘明文凭据。 */
export interface BroadcastCacheInput {
  readonly baseUrl: string
  readonly region: string
  readonly workspaceId: string | undefined
  readonly voice: string
  readonly apiKey: string
  readonly speakText: string
  readonly speechRate?: number
}

function isValidCachedPcm(pcm: Buffer): boolean {
  return pcm.length > 0 && pcm.length <= MAX_PCM_BYTES && pcm.length % 2 === 0
}

function isEligibleForDiskCache(speakText: string): boolean {
  return speakText.length > 0
    && speakText.length <= MAX_DISK_TEXT_CHARS
    && Buffer.byteLength(speakText, 'utf8') <= MAX_DISK_TEXT_BYTES
}

function rateKeySegment(speechRate: number | undefined): string {
  if (speechRate === undefined || !Number.isFinite(speechRate)) return '100'
  return String(Math.round(speechRate * 100))
}

function cacheInputPayload(version: string, input: BroadcastCacheInput): string {
  return JSON.stringify([
    version,
    input.baseUrl,
    input.region,
    input.workspaceId ?? '',
    input.voice,
    rateKeySegment(input.speechRate),
    input.speakText,
  ])
}

async function scopedBroadcastDiskFile(input: BroadcastCacheInput): Promise<string> {
  const dir = join(dshHomeDir(), 'avenlo-voice', 'broadcast-cache')
  const key = await ensureHmacCacheKey(dir, 'broadcast cache')
  const digest = createHmac('sha256', key)
    .update(cacheInputPayload('broadcast-v1', input))
    .update(input.apiKey)
    .digest('hex')
  return join(dir, `${digest}.pcm`)
}

/**
 * 创建有界播报 PCM 缓存（内存 LRU + 短句安全 HMAC 磁盘缓存）。
 * 仅在确认未静默后按需查询；写入失败只记录告警，不影响当前播报。
 * @returns 读取与写入播报音频缓存的操作接口。
 */
export function createBroadcastAudioCache() {
  const memory = new Map<string, Buffer>()
  let memoryBytes = 0

  const memoryKey = (input: BroadcastCacheInput): string => createHash('sha256')
    .update(cacheInputPayload('broadcast-mem-v1', input))
    .update(input.apiKey)
    .digest('hex')

  const putMemory = (key: string, pcm: Buffer): void => {
    if (!isValidCachedPcm(pcm) || pcm.length > MAX_MEMORY_BYTES) return
    const existing = memory.get(key)
    if (existing !== undefined) {
      memory.delete(key)
      memoryBytes -= existing.length
    }
    const copy = Buffer.from(pcm)
    while (memory.size >= MAX_MEMORY_ENTRIES || memoryBytes + copy.length > MAX_MEMORY_BYTES) {
      const oldest = memory.entries().next().value
      if (oldest === undefined) break
      memory.delete(oldest[0])
      memoryBytes -= oldest[1].length
    }
    memory.set(key, copy)
    memoryBytes += copy.length
  }

  return {
    async read(input: BroadcastCacheInput, signal: AbortSignal): Promise<Buffer | undefined> {
      signal.throwIfAborted()
      const key = memoryKey(input)
      const hit = memory.get(key)
      if (hit !== undefined && isValidCachedPcm(hit)) {
        memory.delete(key)
        memory.set(key, hit)
        return Buffer.from(hit)
      }
      if (!isEligibleForDiskCache(input.speakText)) return undefined
      try {
        const file = await scopedBroadcastDiskFile(input)
        signal.throwIfAborted()
        const disk = await readFile(file, { signal })
        if (!isValidCachedPcm(disk)) return undefined
        putMemory(key, disk)
        return disk
      } catch (error) {
        if (signal.aborted || isMissingFileError(error)) return undefined
        console.warn('[avenlo-voice] broadcast cache read unavailable')
        return undefined
      }
    },
    async write(input: BroadcastCacheInput, pcm: Buffer): Promise<void> {
      if (!isValidCachedPcm(pcm)) return
      const key = memoryKey(input)
      putMemory(key, pcm)
      if (!isEligibleForDiskCache(input.speakText)) return
      try {
        const file = await scopedBroadcastDiskFile(input)
        await writeBoundedCacheFile({
          file,
          data: pcm,
          extension: '.pcm',
          maxFiles: MAX_DISK_FILES,
          maxBytes: MAX_DISK_BYTES,
          scopeLabel: 'broadcast cache',
        })
      } catch {
        console.warn('[avenlo-voice] broadcast cache write unavailable')
      }
    },
    clear(): void {
      memory.clear()
      memoryBytes = 0
    },
  }
}

async function clearDirectoryFiles(dir: string, extension: string): Promise<number> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (error) {
    if (isMissingFileError(error)) return 0
    throw error
  }
  let removed = 0
  for (const name of names) {
    if (!name.endsWith(extension)) continue
    await unlinkIfPresent(join(dir, name))
    removed += 1
  }
  return removed
}

/**
 * 清理本地播报 PCM 缓存与音色试听 WAV 缓存文件（不触碰任何配置与凭据文件）。
 * @returns 删除的缓存文件数量。
 */
export async function clearDiskVoiceCaches(): Promise<number> {
  const root = join(dshHomeDir(), 'avenlo-voice')
  const counts = await Promise.all([
    clearDirectoryFiles(join(root, 'broadcast-cache'), '.pcm'),
    clearDirectoryFiles(join(root, 'previews', 'tts'), '.wav'),
    clearDirectoryFiles(join(root, 'previews', 'omni'), '.wav'),
  ])
  return counts.reduce((sum, item) => sum + item, 0)
}

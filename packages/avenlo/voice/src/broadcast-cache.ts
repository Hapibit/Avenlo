import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { link, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { dshHomeDir } from './settings.js'

const CACHE_KEY_BYTES = 32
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

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function unlinkIfPresent(path: string): Promise<void> {
  try {
    await unlink(path)
  } catch (error) {
    if (!isMissingFile(error)) throw error
  }
}

async function readCacheKey(file: string): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const key = Buffer.alloc(CACHE_KEY_BYTES + 1)
    const { bytesRead } = await handle.read(key)
    if (bytesRead !== CACHE_KEY_BYTES) throw new Error('Invalid broadcast cache key length')
    return key.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

async function ensureBroadcastCacheKey(dir: string): Promise<Buffer> {
  const file = join(dir, '.cache-key-v1')
  try {
    return await readCacheKey(file)
  } catch (error) {
    if (!isMissingFile(error)) throw error
  }
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, randomBytes(CACHE_KEY_BYTES), { flag: 'wx', mode: 0o600 })
    try {
      await link(temp, file)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
    return await readCacheKey(file)
  } finally {
    await unlinkIfPresent(temp).catch(() => {
      console.warn('[avenlo-voice] unable to remove temporary broadcast cache key')
    })
  }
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

async function scopedBroadcastDiskFile(input: BroadcastCacheInput): Promise<string> {
  const dir = join(dshHomeDir(), 'avenlo-voice', 'broadcast-cache')
  const key = await ensureBroadcastCacheKey(dir)
  const digest = createHmac('sha256', key)
    .update(JSON.stringify([
      'broadcast-v1',
      input.baseUrl,
      input.region,
      input.workspaceId ?? '',
      input.voice,
      rateKeySegment(input.speechRate),
      input.speakText,
    ]))
    .update(input.apiKey)
    .digest('hex')
  return join(dir, `${digest}.pcm`)
}

async function enforceDiskQuota(dir: string, incomingBytes: number, incomingPath: string): Promise<void> {
  const names = await readdir(dir)
  const entries: Array<{ path: string; size: number; mtimeMs: number }> = []
  let totalBytes = incomingBytes
  for (const name of names) {
    if (!name.endsWith('.pcm')) continue
    const candidate = join(dir, name)
    if (candidate === incomingPath) continue
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      entries.push({ path: candidate, size: info.size, mtimeMs: info.mtimeMs })
      totalBytes += info.size
    } catch (error) {
      if (!isMissingFile(error)) throw error
    }
  }
  if (entries.length + 1 <= MAX_DISK_FILES && totalBytes <= MAX_DISK_BYTES) return
  entries.sort((left, right) => left.mtimeMs - right.mtimeMs)
  let remainingCount = entries.length + 1
  for (const entry of entries) {
    if (remainingCount <= MAX_DISK_FILES && totalBytes <= MAX_DISK_BYTES) break
    await unlinkIfPresent(entry.path)
    remainingCount -= 1
    totalBytes -= entry.size
  }
}

async function writeDiskAtomically(file: string, pcm: Buffer): Promise<void> {
  const dir = dirname(file)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await enforceDiskQuota(dir, pcm.length, file)
  const temp = `${file}.${String(process.pid)}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, pcm, { mode: 0o600 })
    await rename(temp, file)
  } catch (error) {
    await unlinkIfPresent(temp).catch(() => {
      console.warn('[avenlo-voice] unable to remove temporary broadcast cache file')
    })
    throw error
  }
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
    .update(JSON.stringify([
      'broadcast-mem-v1',
      input.baseUrl,
      input.region,
      input.workspaceId ?? '',
      input.voice,
      rateKeySegment(input.speechRate),
      input.speakText,
    ]))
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
        if (signal.aborted || isMissingFile(error)) return undefined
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
        await writeDiskAtomically(file, pcm)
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
    if (isMissingFile(error)) return 0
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

/**
 * `packages/avenlo/memory` 内部共用基础工具：
 * 统一纯记录守卫、严格 `exactOptionalPropertyTypes` 字段过滤、LRU 淘汰、
 * 跨进程文件锁选项、原子文本/JSON 写入、错误归一化与修订指纹计算。
 */
import { createHash, randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type {
  MemoryDomain, MemoryId, MemoryIndexEntry, MemoryProposal, MemoryRecord, MemoryScope, MemoryTrustTier,
} from './types.ts'

/** 跨进程文件锁等待上限（毫秒），避免并发操作命中默认 2 秒超时。 */
export const FILE_LOCK_WAIT_MS = 15_000

/** 敏感本地记忆文件的最小权限原子写入选项。 */
export const ATOMIC_FILE_OPTIONS = { mode: 0o600, dirMode: 0o700 } as const

/** 记忆信任等级排序表（数字越大信任度越高）。 */
export const TRUST_RANK: Readonly<Record<MemoryTrustTier, number>> = {
  T0_OWNER: 3,
  T1_CONFIRMED: 2,
  T2_CONSOLIDATED: 1,
  T3_UNTRUSTED: 0,
}

/**
 * 判断未知值是否为非数组非空纯对象。
 * @param value - 待检测的未知值。
 * @returns 若为普通键值对象则返回 `true`。
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 剥离可选 Markdown 代码围栏（```` ```json ... ``` ````）并从文本中提取合法 JSON 数组。
 * @param rawText - 可能携带 Markdown 围栏或前后说明文字的原始文本。
 * @returns 解析出的 JSON 数组；未定位到合法 `[...]` 数组时返回 `undefined`。
 */
export function extractJsonArrayFromText(rawText: string): unknown[] | undefined {
  const trimmed = rawText.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed)
  const candidate = fenced?.[1]?.trim()
    ?? trimmed.replace(/^```(?:json)?\s*/iu, '').replace(/\s*```$/u, '').trim()
  const start = candidate.indexOf('[')
  const end = candidate.lastIndexOf(']')
  if (start < 0 || end <= start) return undefined
  try {
    const parsed: unknown = JSON.parse(candidate.slice(start, end + 1))
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 过滤对象中值为 `undefined` 的可选属性，满足严格 `exactOptionalPropertyTypes` 而不引入 `undefined` 键。
 * @param input - 待过滤的键值对象。
 * @returns 仅包含非 `undefined` 键的新对象。
 */
export function pickDefined<T extends object>(
  input: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const result: { [K in keyof T]?: Exclude<T[K], undefined> } = {}
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      Object.defineProperty(result, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
  }
  return result
}

/**
 * 提取未知错误的人类可读消息文本。
 * @param error - 捕获到的未知异常值。
 * @returns 规范化的错误描述字符串。
 */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 判断未知错误对象是否携带指定的 `code` 字段（如 `ENOENT`）。
 * @param error - 待检测的未知异常值。
 * @param code - 期望匹配的错误码。
 * @returns 匹配时返回 `true`。
 */
export function isErrorCode(error: unknown, code: string): boolean {
  return isPlainRecord(error) && error['code'] === code
}

/**
 * 判断未知异常是否由 `AbortSignal` 取消触发。
 * @param error - 待检测的未知异常值。
 * @returns 属于中止异常时返回 `true`。
 */
export function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError')
    || isErrorCode(error, 'ABORT_ERR')
}

/**
 * 按 LRU 规则裁剪 `Map` 容量，超出上限时从队首淘汰最旧条目。
 * @param map - 目标有界映射。
 * @param maxEntries - 允许保留的最大条目数（最小按 `1` 处理或 `0` 清空）。
 * @param onEvict - 可选的淘汰后置清理回调。
 */
export function evictMapHead<K, V>(
  map: Map<K, V>,
  maxEntries: number,
  onEvict?: (key: K, value: V) => void,
): void {
  const limit = Math.max(0, maxEntries)
  while (map.size > limit) {
    const oldestKey = map.keys().next().value
    if (oldestKey === undefined) break
    const oldestValue = map.get(oldestKey)
    map.delete(oldestKey)
    if (oldestValue !== undefined && onEvict !== undefined) {
      onEvict(oldestKey, oldestValue)
    }
  }
}

/**
 * 向有界 `Map` 写入或刷新键值，并在超出容量上限时淘汰最旧条目。
 * @param map - 目标有界 LRU 映射。
 * @param key - 待写入或刷新的键。
 * @param value - 对应值。
 * @param maxEntries - 最大保留条目数。
 * @param onEvict - 可选的淘汰后置清理回调。
 */
export function touchLruMap<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
  onEvict?: (key: K, value: V) => void,
): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  evictMapHead(map, maxEntries, onEvict)
}

/**
 * 向有界 `Set` 写入或刷新键位，并在超出容量上限时淘汰最旧条目。
 * @param set - 目标有界 LRU 集合。
 * @param key - 待写入或刷新的键。
 * @param maxEntries - 最大保留条目数。
 */
export function touchLruSet(set: Set<string>, key: string, maxEntries: number): void {
  if (set.has(key)) set.delete(key)
  set.add(key)
  const limit = Math.max(0, maxEntries)
  while (set.size > limit) {
    const oldestKey = set.keys().next().value
    if (oldestKey === undefined) break
    set.delete(oldestKey)
  }
}

/**
 * 构造跨进程文件锁等待与取消选项。
 * @param signal - 可选取消信号。
 * @returns 带 `waitMs` 与可选 `signal` 的文件锁选项对象。
 */
export function lockOptions(signal?: AbortSignal): { readonly signal?: AbortSignal; readonly waitMs: number } {
  return signal === undefined ? { waitMs: FILE_LOCK_WAIT_MS } : { signal, waitMs: FILE_LOCK_WAIT_MS }
}

/**
 * 以 `0o600` 文件权限与 `0o700` 目录权限原子写入 UTF-8 文本文件。
 * @param filePath - 目标文件路径。
 * @param content - 待写入的完整文本内容。
 */
export async function writeTextAtomic(
  filePath: string,
  content: string,
  options: { readonly ensureDir?: boolean } = {},
): Promise<void> {
  if (options.ensureDir !== false) {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  }
  const tmpPath = `${filePath}.${String(process.pid)}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
  try {
    await rename(tmpPath, filePath)
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined)
    throw err
  }
}

/**
 * 以格式化 JSON + 尾换行方式原子写入本地持久化文件（权限 `0o600`）。
 * @param filePath - 目标 JSON 文件路径。
 * @param value - 待序列化的 JSON 数据。
 */
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, ATOMIC_FILE_OPTIONS)
}

/** 读取单个持久化文件的指纹（含设备、inode、字节数与纳秒时间戳），缺失返回 `'missing'`，异常返回 `''`。 */
export function readFileDiskStamp(filePath: string): string {
  try {
    const st = statSync(filePath, { bigint: true })
    return `${String(st.dev)}:${String(st.ino)}:${String(st.size)}:${String(st.mtimeNs)}:${String(st.ctimeNs)}`
  } catch (error) {
    return isErrorCode(error, 'ENOENT') ? 'missing' : ''
  }
}

/** 按文件维度独立跟踪 `memories.json` / `recent.json` / `memory-preferences.json` 的磁盘指纹，避免跨进程并发写相互覆盖。 */
export interface DocsDiskStamps {
  readonly memory: string
  readonly recent: string
  readonly prefs: string
}

export class DocsDiskStampTracker {
  private stamps: DocsDiskStamps
  constructor(private readonly memoryFile: string, private readonly recentFile: string, private readonly prefsFile: string) {
    this.stamps = this.read()
  }
  read(): DocsDiskStamps {
    return {
      memory: readFileDiskStamp(this.memoryFile),
      recent: readFileDiskStamp(this.recentFile),
      prefs: readFileDiskStamp(this.prefsFile),
    }
  }
  hasStale(current: DocsDiskStamps = this.read()): boolean {
    const diff = (next: string, prev: string) => next !== '' && prev !== '' && next !== prev
    return diff(current.memory, this.stamps.memory) || diff(current.recent, this.stamps.recent) || diff(current.prefs, this.stamps.prefs)
  }
  mark(slot: keyof DocsDiskStamps, explicitStamp?: string): void {
    const path = slot === 'memory' ? this.memoryFile : slot === 'recent' ? this.recentFile : this.prefsFile
    const stamp = explicitStamp ?? readFileDiskStamp(path)
    if (stamp !== '') this.stamps = { ...this.stamps, [slot]: stamp }
  }
  apply(next: DocsDiskStamps): void {
    this.stamps = {
      memory: next.memory !== '' ? next.memory : this.stamps.memory,
      recent: next.recent !== '' ? next.recent : this.stamps.recent,
      prefs: next.prefs !== '' ? next.prefs : this.stamps.prefs,
    }
  }
}

/** 安全解析 JSON 字符串数组列，损坏或类型非法时触发 `onCorrupt` 并保留可恢复的字符串元素。 */
export function parseJsonStringArray(raw: string | undefined, onCorrupt: (error: unknown) => void): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      onCorrupt(new TypeError('Expected JSON array of strings'))
      return []
    }
    const strings = parsed.filter((item): item is string => typeof item === 'string')
    if (strings.length !== parsed.length) onCorrupt(new TypeError('Expected JSON array of strings'))
    return strings
  } catch (error) {
    onCorrupt(error)
    return []
  }
}

/**
 * 按 Unicode 码点边界截断字符串，保证 UTF-8 字节长度严格不超过 `maxBytes`。
 * @param value - 原始字符串。
 * @param maxBytes - 允许的最大 UTF-8 字节数。
 * @returns 截断后的合法 UTF-8 字符串。
 */
export function truncateUtf8Bytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let bytes = 0
  let out = ''
  for (const cp of value) {
    const nextBytes = Buffer.byteLength(cp, 'utf8')
    if (bytes + nextBytes > maxBytes) break
    out += cp
    bytes += nextBytes
  }
  return out
}

/**
 * 解析记忆提案或正式记录对应的信任等级数值，缺省时按来源类型回退。
 * @param record - 含可选 `trustTier` 与 `source` 的记忆记录片段。
 * @returns 对应的信任等级排序数值。
 */
export function trustRankOf(record: Pick<MemoryProposal, 'trustTier' | 'source'>): number {
  if (record.trustTier !== undefined) return TRUST_RANK[record.trustTier]
  if (record.source.kind === 'owner-ui') return TRUST_RANK.T0_OWNER
  if (record.source.kind === 'subagent-proposal') {
    return record.source.taintedByExternal ? TRUST_RANK.T3_UNTRUSTED : TRUST_RANK.T2_CONSOLIDATED
  }
  return TRUST_RANK.T1_CONFIRMED
}

/**
 * 比较两个 ISO 时间戳并返回较新的一个（遇到非法时间值时优先保留有效的一侧）。
 * @param first - 第一个 ISO 时间字符串。
 * @param second - 第二个 ISO 时间字符串。
 * @returns 较新的 ISO 时间字符串。
 */
export function newerIsoTimestamp(first: string, second: string): string {
  const firstTime = Date.parse(first)
  const secondTime = Date.parse(second)
  if (!Number.isFinite(firstTime)) return second
  if (!Number.isFinite(secondTime)) return first
  return secondTime > firstTime ? second : first
}

/**
 * 计算单条活跃记忆的索引版本哈希（供模型索引与运行时数据库共用）。
 * @param record - 用于生成内容与元信息修订摘要的记忆记录片段。
 * @returns 确定性十六进制修订哈希字符串。
 */
export function computeRecordRevisionHash(
  record: Pick<MemoryRecord, 'text' | 'domain' | 'kind' | 'topic' | 'tags' | 'globs' | 'mastery'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify({
      text: record.text,
      domain: record.domain ?? null,
      kind: record.kind ?? null,
      topic: record.topic ?? null,
      tags: record.tags ?? [],
      globs: record.globs ?? [],
      mastery: record.mastery ?? 'active',
    }), 'utf8')
    .digest('hex')
    .slice(0, 24)
}

/**
 * 判断两个记忆作用域是否精确相等。
 * @param left - 左侧作用域。
 * @param right - 右侧作用域。
 * @returns 同域且同标识时返回 `true`。
 */
export function sameMemoryScope(left: MemoryScope | undefined, right: MemoryScope): boolean {
  if (left === undefined || left.kind !== right.kind) return false
  if (left.kind === 'global') return true
  if (left.kind === 'workspace' && right.kind === 'workspace') return left.workspaceId === right.workspaceId
  if (left.kind === 'session' && right.kind === 'session') return left.sessionId === right.sessionId
  return false
}

/**
 * 规范化可选主题过滤词（去首尾空白并转小写）；空白字符串返回 `undefined`。
 * @param topic - 原始主题筛选字符串。
 * @returns 规范化后的非空小写主题词或 `undefined`。
 */
export function normalizeTopicFilter(topic?: string): string | undefined {
  if (typeof topic !== 'string') return undefined
  const trimmed = topic.trim()
  return trimmed.length > 0 ? trimmed.toLocaleLowerCase() : undefined
}

/**
 * 判断一条记忆记录是否同时满足可选业务域与主题子串过滤条件。
 * @param record - 待筛选的记忆记录片段。
 * @param domain - 可选业务域精确过滤。
 * @param topicFilter - 规范化后的小写主题子串过滤。
 * @returns 满足条件时返回 `true`。
 */
export function matchesDomainAndTopic(
  record: Pick<MemoryRecord, 'domain' | 'topic'>,
  domain?: MemoryDomain,
  topicFilter?: string,
): boolean {
  if (domain !== undefined && record.domain !== domain) return false
  if (topicFilter !== undefined && !(record.topic ?? '').toLocaleLowerCase().includes(topicFilter)) return false
  return true
}

const SHA256_REV_HEX_RE = /^[0-9a-f]{24}$/u

/**
 * 过滤异步模型索引回写批次：仅保留当前仍然活跃（且标准修订哈希一致）的记忆条目，防止已遗忘记录留下僵尸索引。
 * @param records - 当前记忆文档中的全部记录。
 * @param isActive - 活跃状态判定函数（`memoryValidity(document)`）。
 * @param entries - 待落盘的模型索引条目列表。
 * @returns 通过活体与版本校验的索引条目及对应的活跃记忆记录列表。
 */
export function filterLiveModelIndexEntries(
  records: readonly MemoryRecord[],
  isActive: (id: MemoryId) => boolean,
  entries: readonly MemoryIndexEntry[],
): { readonly liveEntries: MemoryIndexEntry[]; readonly enrichedRecords: MemoryRecord[] } {
  const activeById = new Map<string, MemoryRecord>()
  for (const row of records) {
    if (isActive(row.id)) activeById.set(row.id, row)
  }
  const liveEntries: MemoryIndexEntry[] = []
  const enrichedIds = new Set<string>()
  const enrichedRecords: MemoryRecord[] = []
  for (const entry of entries) {
    const liveRow = activeById.get(entry.id)
    if (liveRow === undefined) continue
    if (SHA256_REV_HEX_RE.test(entry.revisionHash) && computeRecordRevisionHash(liveRow) !== entry.revisionHash) {
      continue
    }
    liveEntries.push(entry)
    if (!enrichedIds.has(entry.id)) {
      enrichedIds.add(entry.id)
      enrichedRecords.push(liveRow)
    }
  }
  return { liveEntries, enrichedRecords }
}

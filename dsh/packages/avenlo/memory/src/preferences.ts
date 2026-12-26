/** 保留home@1.3.4的pinned/importance排序语义；元数据由原MemoryStore拥有。 */
import type { MemoryPreference } from './types.ts'
import { memoryId } from './durable.ts'

/** 独立元数据文件，不升级或复制memories.json。 */
export interface MemoryPreferencesDocument { version: 1; items: MemoryPreference[] }

/** 缺文件时构造只读默认值。
 * @returns 空的排序元数据表，可作为新文档独立修改。
 */
export function emptyPreferences(): MemoryPreferencesDocument { return { version: 1, items: [] } }

export function parsePreferenceEntry(raw: unknown): MemoryPreference {
  if (typeof raw !== 'object' || raw === null || !('factId' in raw) || !('pinned' in raw) || typeof raw.pinned !== 'boolean'
    || !('importance' in raw) || typeof raw.importance !== 'number' || !Number.isInteger(raw.importance) || raw.importance < 0 || raw.importance > 100
    || !('updatedAt' in raw) || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt)) || new Date(raw.updatedAt).toISOString() !== raw.updatedAt) throw new Error('memory: invalid preference entry')
  return { factId: memoryId(raw.factId), pinned: raw.pinned, importance: raw.importance, updatedAt: raw.updatedAt }
}

/**
 * 移植home lib/learn.mjs的置顶100分与importance×0.6；未设置保留旧排序。
 * @param preference - 已校验、与当前有效事实身份配对的元数据。
 * @returns 用于降序排序的权重。未设置元数据时为 0。
 */
export function preferenceScore(preference: MemoryPreference | undefined): number {
  return preference === undefined ? 0 : (preference.pinned ? 100 : 0) + preference.importance * .6
}

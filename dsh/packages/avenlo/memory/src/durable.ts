/** JSON 文件边界的完整校验；错误文件不会被当作空库覆盖。 */
import { readFile } from 'node:fs/promises'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { ApprovalRecord, MemoryCategory, MemoryDraft, MemoryId, MemoryRecord, MemorySource, RecentNote } from './types.ts'

export interface MemoryDocument { format: 1; drafts: MemoryDraft[]; records: MemoryRecord[]; approvals: ApprovalRecord[] }
export interface RecentDocument { format: 1; notes: RecentNote[] }

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('memory: invalid JSON object')
  return value as Record<string, unknown>
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('memory: invalid JSON array')
  return value
}
function string(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error('memory: invalid nonempty string')
  return value
}
function boundedString(value: unknown, maxBytes: number): string {
  const result = string(value)
  if (Buffer.byteLength(result) > maxBytes) throw new Error(`memory: durable text exceeds ${maxBytes} bytes`)
  return result
}
export function memoryId(value: unknown): MemoryId { return string(value) as MemoryId }
function ids(value: unknown): MemoryId[] { return array(value).map(memoryId) }
function sequences(value: unknown): number[] {
  return array(value).map(item => {
    if (typeof item !== 'number' || !Number.isSafeInteger(item) || item < 0) throw new Error('memory: invalid source sequence')
    return item
  })
}
function source(value: unknown): MemorySource {
  const raw = object(value)
  const nature = raw.nature
  if (nature !== 'reported' && nature !== 'observed' && nature !== 'fictional') throw new Error('memory: invalid source nature')
  return { sessionId: SessionId(string(raw.sessionId)), seqs: sequences(raw.seqs), detail: boundedString(raw.detail, 1024), nature }
}
function category(value: unknown): MemoryCategory {
  if (value !== 'user_fact' && value !== 'ai_background' && value !== 'shared_experience') throw new Error('memory: invalid category')
  return value
}
function draft(value: unknown): MemoryDraft {
  const raw = object(value)
  return {
    id: memoryId(raw.id), category: category(raw.category), text: boundedString(raw.text, 4096),
    source: source(raw.source), createdAt: string(raw.createdAt),
    ...raw.replaces === undefined ? {} : { replaces: memoryId(raw.replaces) },
    ...raw.derivedFrom === undefined ? {} : { derivedFrom: ids(raw.derivedFrom) },
  }
}
function record(value: unknown): MemoryRecord {
  const raw = object(value)
  const status = raw.status
  if (status !== 'active' && status !== 'superseded' && status !== 'deleted' && status !== 'invalidated') throw new Error('memory: invalid record status')
  return {
    ...draft(raw), factId: memoryId(raw.factId), status, approvedBy: string(raw.approvedBy),
    ...raw.supersededBy === undefined ? {} : { supersededBy: memoryId(raw.supersededBy) },
    ...raw.invalidatedBy === undefined ? {} : { invalidatedBy: memoryId(raw.invalidatedBy) },
  }
}
function approval(value: unknown): ApprovalRecord {
  const raw = object(value)
  return { id: string(raw.id), at: string(raw.at), drafts: array(raw.drafts).map(draft), approve: ids(raw.approve), reject: ids(raw.reject) }
}
function note(value: unknown): RecentNote {
  const raw = object(value)
  const sharing = raw.sharing
  if (sharing !== 'session' && sharing !== 'shared') throw new Error('memory: invalid recent sharing')
  return {
    id: string(raw.id), at: string(raw.at), text: boundedString(raw.text, 2048), source: source(raw.source), sharing,
    shadowedSeqs: sequences(raw.shadowedSeqs),
    ...raw.memoryIds === undefined ? {} : { memoryIds: ids(raw.memoryIds) },
  }
}
function format(value: unknown): Record<string, unknown> {
  const raw = object(value)
  if (raw.format !== 1) throw new Error('memory: unsupported file format')
  return raw
}
/** 校验长期库，保留失效链和批准时展示的内容。 */
export function parseMemories(value: unknown): MemoryDocument {
  const raw = format(value)
  const result: MemoryDocument = { format: 1, drafts: array(raw.drafts).map(draft), records: array(raw.records).map(record), approvals: array(raw.approvals).map(approval) }
  const all = [...result.drafts, ...result.records].map(item => item.id)
  if (new Set(all).size !== all.length) throw new Error('memory: duplicate durable identity')
  return result
}
/** 校验近期事件，不把缺失字段静默降级成公开记录。 */
export function parseRecent(value: unknown): RecentDocument {
  const raw = format(value)
  return { format: 1, notes: array(raw.notes).map(note) }
}
/** 只有首次不存在可创建空库；损坏、权限及 IO 错误向上传递。 */
export async function readDocument<T>(path: string, parse: (value: unknown) => T, empty: () => T): Promise<T> {
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return empty()
    throw error
  }
  const value: unknown = JSON.parse(text)
  return parse(value)
}

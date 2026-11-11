/** 唯一产品人设文件；Session 模拟状态仅存在本实例内。 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { SessionId } from '@deepseek-ai/dsh-session'
import { applyMoodEvent, createMood, pruneGrowth, styleOf, visibleGrowth } from './model.ts'
import type { CompanionLimits, CompanionSnapshot, GrowthId, GrowthInput, GrowthTrait, GrowthUpdate, MoodChange, MoodState, PersonaRecord, PersonaUpdate } from './types.ts'

const defaultPersona = (): PersonaRecord => ({ name: 'Avenlo', description: '', style: styleOf({}), growthEnabled: false, growth: [] })
const POLICY = '可编辑、可撤销的模拟成长附录，低于基础人设；不是用户事实或真实共同经历。'

function bounded(text: string, bytes: number, field: string, empty = false): void {
  if ((!empty && text.trim().length === 0) || Buffer.byteLength(text) > bytes) throw new Error(`companion: ${field} exceeds UTF-8 byte limit or is empty`)
}
function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('companion: invalid JSON object')
  return value as Record<string, unknown>
}
function string(value: unknown): string { if (typeof value !== 'string') throw new Error('companion: invalid string'); return value }
function boolean(value: unknown): boolean { if (typeof value !== 'boolean') throw new Error('companion: invalid boolean'); return value }
function number(value: unknown): number { if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('companion: invalid number'); return value }

function parse(value: unknown): PersonaRecord {
  const document = object(value)
  if (document.format !== 1) throw new Error('companion: unsupported file format')
  const raw = object(document.persona)
  const style = object(raw.style)
  const length = style.length, swearLevel = style.swearLevel
  if (length !== 'short' && length !== 'normal' && length !== 'long') throw new Error('companion: invalid style length')
  if (swearLevel !== 'off' && swearLevel !== 'light' && swearLevel !== 'mid' && swearLevel !== 'custom') throw new Error('companion: invalid swear policy')
  if (!Array.isArray(style.swearWords) || !Array.isArray(raw.growth)) throw new Error('companion: invalid arrays')
  const growth = raw.growth.map((value): GrowthTrait => {
    const item = object(value)
    return {
      id: string(item.id) as GrowthId, text: string(item.text), source: string(item.source), weight: number(item.weight),
      pinned: boolean(item.pinned), enabled: boolean(item.enabled), createdAt: number(item.createdAt), updatedAt: number(item.updatedAt),
    }
  })
  return {
    name: string(raw.name), description: string(raw.description), growthEnabled: boolean(raw.growthEnabled), growth,
    style: { length, sass: number(style.sass), cute: number(style.cute), action: number(style.action), swearLevel,
      swearWords: style.swearWords.map(string), filler: boolean(style.filler), selfMock: boolean(style.selfMock), custom: string(style.custom) },
  }
}
async function read(path: string): Promise<PersonaRecord | undefined> {
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  const value: unknown = JSON.parse(text)
  return parse(value)
}

/** 一个持久人设、多个独立 Session 当前态；没有记忆库或私有生成器。 */
export class CompanionStore {
  private pending: Promise<void> = Promise.resolve()
  private readonly moods = new Map<SessionId, MoodState>()
  readonly maxSnapshotBytes: number
  private readonly maxGrowth: number
  private readonly maxVisible: number

  private constructor(private readonly path: string, private record: PersonaRecord, limits: CompanionLimits) {
    this.maxSnapshotBytes = limits.maxSnapshotBytes ?? 16_384
    this.maxGrowth = limits.maxGrowthEntries ?? 12
    this.maxVisible = limits.maxVisibleGrowthEntries ?? 8
    if (!Number.isInteger(this.maxSnapshotBytes) || this.maxSnapshotBytes < 512 || this.maxSnapshotBytes > 16_384) throw new Error('companion: invalid snapshot byte limit')
    if (!Number.isInteger(this.maxGrowth) || this.maxGrowth < 1 || this.maxGrowth > 30) throw new Error('companion: invalid growth limit')
    if (!Number.isInteger(this.maxVisible) || this.maxVisible < 1 || this.maxVisible > 12) throw new Error('companion: invalid visible growth limit')
    this.validate(record)
  }

  /** 在 apply 时打开唯一文件；不存在时一次创建中性初值。 */
  static async open(path: string, limits: CompanionLimits = {}): Promise<CompanionStore> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const record = await withFileLock(path, async () => {
      const existing = await read(path)
      if (existing !== undefined) return existing
      const initial = defaultPersona()
      await writeFileAtomic(path, `${JSON.stringify({ format: 1, persona: initial }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      return initial
    })
    return new CompanionStore(path, record, limits)
  }

  private serialize<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const task = this.pending.then(() => { signal?.throwIfAborted(); return operation() })
    this.pending = task.then(() => {}, () => {})
    return task
  }
  private mutate<T>(change: (next: PersonaRecord) => T, signal?: AbortSignal): Promise<T> {
    return this.serialize(() => withFileLock(this.path, async () => {
      const next = await read(this.path)
      signal?.throwIfAborted()
      if (next === undefined) throw new Error('companion: persona file disappeared')
      const result = change(next)
      this.validate(next)
      for (const [session, mood] of this.moods) this.assertSnapshot(next, mood, session)
      signal?.throwIfAborted()
      await writeFileAtomic(this.path, `${JSON.stringify({ format: 1, persona: next }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.record = next
      return structuredClone(result)
    }, signal === undefined ? undefined : { signal }), signal)
  }
  private validate(record: PersonaRecord): void {
    bounded(record.name, 128, 'name')
    bounded(record.description, 2048, 'persona description', true)
    bounded(record.style.custom, 1200, 'custom style', true)
    for (const value of [record.style.sass, record.style.cute, record.style.action]) {
      if (!Number.isInteger(value) || value < 0 || value > 2) throw new Error('companion: invalid durable style level')
    }
    if (record.style.swearWords.length > 12) throw new Error('companion: too many style words')
    for (const word of record.style.swearWords) bounded(word, 64, 'style word')
    if (record.growth.length > this.maxGrowth) throw new Error('companion: growth entry limit exceeded')
    if (new Set(record.growth.map(item => item.id)).size !== record.growth.length) throw new Error('companion: duplicate growth id')
    for (const item of record.growth) {
      bounded(item.text, 240, 'growth text'); bounded(item.source, 512, 'growth source')
      if (!Number.isFinite(item.weight) || item.weight < 0 || item.weight > 100) throw new Error('companion: invalid growth weight')
    }
    if (Buffer.byteLength(JSON.stringify(record)) > 12_000) throw new Error('companion: persona record byte limit exceeded')
    this.assertSnapshot(record, createMood(0), SessionId('configuration-check'))
  }
  private buildSnapshot(record: PersonaRecord, mood: MoodState): CompanionSnapshot {
    return {
      persona: { name: record.name, description: record.description, style: structuredClone(record.style) },
      growthPolicy: POLICY,
      growth: record.growthEnabled ? structuredClone(visibleGrowth(record.growth, this.maxVisible, Date.now())) : [],
      mood: { ...structuredClone(mood), simulated: true },
    }
  }
  private assertSnapshot(record: PersonaRecord, mood: MoodState, session: SessionId): void {
    const value = this.buildSnapshot(record, mood)
    const bytes = Buffer.byteLength(JSON.stringify({ domain: 'avenlo-companion', scope: { kind: 'session', id: session }, value }))
    if (bytes > this.maxSnapshotBytes) throw new Error(`companion: complete domain exceeds ${this.maxSnapshotBytes} bytes`)
  }

  /** 人设当前值的副本；不读取别的插件或记忆后端。 */
  persona(): PersonaRecord { return structuredClone(this.record) }
  /** 显式编辑唯一基础设定；超限在持久化前拒绝。 */
  updatePersona(update: PersonaUpdate, signal?: AbortSignal): Promise<void> {
    return this.mutate(next => {
      if (update.name !== undefined) next.name = update.name.trim()
      if (update.description !== undefined) next.description = update.description.trim()
      if (update.style !== undefined) next.style = styleOf({ ...next.style, ...update.style })
    }, signal)
  }
  /** 为一个真实 live Session 创建新的短时状态。 */
  attachSession(session: SessionId): Promise<void> {
    return this.serialize(async () => {
      if (this.moods.has(session)) return
      const mood = createMood(Date.now())
      this.assertSnapshot(this.record, mood, session)
      this.moods.set(session, mood)
    })
  }
  /** 释放短时状态；重开不从旧文件恢复它。 */
  detachSession(session: SessionId): Promise<void> { return this.serialize(async () => { this.moods.delete(session) }) }
  /** 当前人设与当前 Session 模拟状态的有界值。 */
  snapshot(session: SessionId): CompanionSnapshot {
    const mood = this.moods.get(session)
    if (mood === undefined) throw new Error('companion: Session is not attached')
    return this.buildSnapshot(this.record, mood)
  }
  /** 只按逻辑工具指令改变本 Session 状态，不推断用户情绪。 */
  setMood(session: SessionId, change: MoodChange, signal?: AbortSignal): Promise<void> {
    return this.serialize(async () => {
      const current = this.moods.get(session)
      if (current === undefined) throw new Error('companion: Session is not attached')
      const next = applyMoodEvent(current, change, Date.now())
      bounded(next.label, 128, 'mood label'); bounded(next.reason, 256, 'mood reason')
      this.assertSnapshot(this.record, next, session)
      this.moods.set(session, next)
    }, signal)
  }
  /** 用户可控制模拟附录是否参与表达；不创建长期记忆。 */
  setGrowthEnabled(enabled: boolean, signal?: AbortSignal): Promise<void> { return this.mutate(next => { next.growthEnabled = enabled }, signal) }
  /** 添加模拟成长；完整返回被逐出的身份，避免静默丢弃用户条目。 */
  addGrowth(input: GrowthInput, signal?: AbortSignal): Promise<{ id: GrowthId; retained: boolean; evicted: GrowthId[] }> {
    return this.mutate(next => {
      if (!next.growthEnabled) throw new Error('companion: growth is disabled by the user')
      const now = Date.now(), id = randomUUID() as GrowthId
      const item: GrowthTrait = { id, text: input.text.trim(), source: input.source, weight: input.weight ?? 1, pinned: input.pinned ?? false, enabled: input.enabled ?? true, createdAt: now, updatedAt: now }
      const all = [...next.growth, item]
      next.growth = pruneGrowth(all, this.maxGrowth, now)
      const retained = new Set(next.growth.map(entry => entry.id))
      return { id, retained: retained.has(id), evicted: all.filter(entry => !retained.has(entry.id)).map(entry => entry.id) }
    }, signal)
  }
  /** 用户可更正已有模拟附录，不改基础人设或回写长期事实。 */
  editGrowth(id: GrowthId, update: GrowthUpdate, signal?: AbortSignal): Promise<void> {
    return this.mutate(next => {
      const item = next.growth.find(entry => entry.id === id)
      if (item === undefined) throw new Error('companion: unknown growth entry')
      Object.assign(item, update, { updatedAt: Date.now() })
    }, signal)
  }
  /** 撤销一个当前模拟特征。 */
  removeGrowth(id: GrowthId, signal?: AbortSignal): Promise<void> {
    return this.mutate(next => {
      if (!next.growth.some(entry => entry.id === id)) throw new Error('companion: unknown growth entry')
      next.growth = next.growth.filter(entry => entry.id !== id)
    }, signal)
  }
  /** 卸载前等待已开始的本域操作，不创建额外发布代次。 */
  idle(): Promise<void> { return this.pending }
}

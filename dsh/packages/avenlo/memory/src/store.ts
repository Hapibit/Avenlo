/** 本地 JSON 真源；批准/失效关系在一个长期文件内提交，近期读取始终检查它。 */
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { memoryId, parseMemories, parseRecent, readDocument } from './durable.ts'
import { factDependency, memoryValidity } from './validity.ts'
import type { MemoryDocument, RecentDocument } from './durable.ts'
import type { MemoryDraft, MemoryId, MemoryProposal, MemoryRecord, MemoryReview, MemoryDecision, ApprovalRecord, RecentNote, RecentNoteInput, MemoryLimits, RecentWriter, MemoryCategory } from './types.ts'

/** 产品近期上限；配置只能下调，包含输出包装和元数据。 */
export const RECENT_HARD_BYTES = 2048
export const RECENT_HARD_ITEMS = 8
const emptyMemories = (): MemoryDocument => ({ format: 1, drafts: [], records: [], approvals: [] })
const emptyRecent = (): RecentDocument => ({ format: 1, notes: [] })
const contextText = (notes: readonly RecentNote[]): string => notes.length === 0 ? '' : `<recent_memory>\n${JSON.stringify(notes)}\n</recent_memory>`

function uniqueIds(input: MemoryId | readonly MemoryId[]): MemoryId[] {
  const values = typeof input === 'string' ? [input] : [...input]
  if (values.length === 0 || values.length > 64 || new Set(values).size !== values.length) throw new Error('memory: expected 1–64 distinct ids')
  return values
}
function boundedText(text: string, bytes: number, field: string): void {
  if (text.trim().length === 0 || Buffer.byteLength(text) > bytes) throw new Error(`memory: ${field} exceeds UTF-8 byte limit or is empty`)
}
function validateReferences(document: MemoryDocument, proposal: MemoryProposal): void {
  const active = memoryValidity(document)
  if (proposal.replaces !== undefined && !active(proposal.replaces)) throw new Error('memory: replacement is no longer active')
  for (const id of proposal.derivedFrom ?? []) if (!active(id)) throw new Error('memory: derived source is no longer active')
  if (proposal.replaces !== undefined) {
    const root = document.records.find(row => row.id === proposal.replaces)!.factId
    const dependsOnOldFact = factDependency(document, root)
    if ((proposal.derivedFrom ?? []).some(id => dependsOnOldFact(id))) throw new Error('memory: replacement cannot depend on the fact it would invalidate')
  }
}
function invalidate(document: MemoryDocument, id: MemoryId, replacement?: MemoryId): void {
  const target = document.records.find(row => row.id === id)
  if (target === undefined) throw new Error('memory: unknown fact')
  const affected = factDependency(document, target.factId)
  for (const row of document.records) {
    if (!affected(row.id)) continue
    if (replacement !== undefined && row.factId === target.factId) {
      if (row.status === 'active') { row.status = 'superseded'; row.supersededBy = replacement }
    } else {
      row.status = row.factId === target.factId ? 'deleted' : 'invalidated'
      row.invalidatedBy = replacement ?? id
    }
  }
}

/** 进程内唯一拥有者使用的文件存储，不向 Cordis 暴露读写服务。 */
export class MemoryStore {
  private pending: Promise<void> = Promise.resolve()
  private readonly reviews = new WeakMap<MemoryReview, readonly MemoryDraft[]>()
  private readonly memoryFile: string
  private readonly recentFile: string
  private readonly maxItems: number
  private readonly maxBytes: number

  private constructor(directory: string, private memories: MemoryDocument, private recent: RecentDocument, limits: MemoryLimits) {
    this.memoryFile = join(directory, 'memories.json')
    this.recentFile = join(directory, 'recent.json')
    this.maxItems = limits.maxRecentItems ?? RECENT_HARD_ITEMS
    this.maxBytes = limits.maxRecentBytes ?? RECENT_HARD_BYTES
    if (!Number.isInteger(this.maxItems) || this.maxItems < 1 || this.maxItems > RECENT_HARD_ITEMS) throw new Error('memory: invalid recent item limit')
    if (!Number.isInteger(this.maxBytes) || this.maxBytes < 64 || this.maxBytes > RECENT_HARD_BYTES) throw new Error('memory: invalid recent byte limit')
    this.recent.notes = this.bounded(this.recent.notes)
  }

  /** 打开文件一次；同步 provider 只读取本实例的已提交快照。 */
  static async open(directory: string, limits: MemoryLimits = {}): Promise<MemoryStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const memories = await readDocument(join(directory, 'memories.json'), parseMemories, emptyMemories)
    const recent = await readDocument(join(directory, 'recent.json'), parseRecent, emptyRecent)
    return new MemoryStore(directory, memories, recent, limits)
  }

  private serialize<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const operation = this.pending.then(() => { signal?.throwIfAborted(); return run() })
    // 尾链只隔离先前失败；原 operation 的拒绝仍返回给调用者。
    this.pending = operation.then(() => {}, () => {})
    return operation
  }

  private mutate<T>(change: (document: MemoryDocument) => T, signal?: AbortSignal): Promise<T> {
    return this.serialize(() => withFileLock(this.memoryFile, async () => {
      const next = await readDocument(this.memoryFile, parseMemories, emptyMemories)
      signal?.throwIfAborted()
      const result = change(next)
      signal?.throwIfAborted()
      await writeFileAtomic(this.memoryFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.memories = next
      return structuredClone(result)
    }, signal === undefined ? undefined : { signal }), signal)
  }

  private mutateRecent<T>(change: (document: RecentDocument) => T, signal?: AbortSignal): Promise<T> {
    return this.serialize(() => withFileLock(this.recentFile, async () => {
      const next = await readDocument(this.recentFile, parseRecent, emptyRecent)
      signal?.throwIfAborted()
      const result = change(next)
      next.notes = this.bounded(next.notes)
      signal?.throwIfAborted()
      await writeFileAtomic(this.recentFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
      this.recent = next
      return structuredClone(result)
    }, signal === undefined ? undefined : { signal }), signal)
  }

  /** 写候选项，不使其可检索，也不自动生成近期条目。 */
  async propose(input: MemoryProposal, signal?: AbortSignal): Promise<MemoryDraft> {
    boundedText(input.text, 4096, 'memory text')
    boundedText(input.source.detail, 1024, 'source detail')
    return this.mutate(document => {
      if (document.drafts.length >= 256) throw new Error('memory: pending draft limit reached')
      validateReferences(document, input)
      const draft: MemoryDraft = { ...structuredClone(input), id: memoryId(randomUUID()), createdAt: new Date().toISOString() }
      document.drafts.push(draft)
      return draft
    }, signal)
  }

  /** 精确读取有效批准条目；不返回草稿、旧值或失效摘要。 */
  get(id: MemoryId): MemoryRecord | undefined {
    const row = this.memories.records.find(item => item.id === id)
    return row !== undefined && memoryValidity(this.memories)(id) ? structuredClone(row) : undefined
  }

  /** 关键词/全文子串检索；本刀不提供向量语义检索。 */
  search(query: string, category?: MemoryCategory, limit = 5): MemoryRecord[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('memory: search limit must be 1–20')
    const terms = query.toLocaleLowerCase().trim().split(/\s+/u).filter(Boolean)
    const active = memoryValidity(this.memories)
    return this.memories.records
      .filter(item => active(item.id) && (category === undefined || item.category === category))
      .map(item => ({ item, score: terms.reduce((sum, term) => sum + (item.text.toLocaleLowerCase().includes(term) ? 1 : 0), 0) }))
      .filter(row => terms.length === 0 || row.score > 0)
      .sort((a, b) => b.score - a.score || b.item.createdAt.localeCompare(a.item.createdAt) || a.item.id.localeCompare(b.item.id))
      .slice(0, limit).map(row => structuredClone(row.item))
  }

  /** Host 批准界面所需草稿；不作为已记忆的检索结果。 */
  drafts(): MemoryDraft[] { return structuredClone(this.memories.drafts) }
  /** 本地审计记录；不注册模型读取工具。 */
  approvals(): ApprovalRecord[] { return structuredClone(this.memories.approvals) }

  /** 捕获用户将看到的精确草稿内容；只供受信 Host 问答链使用。 */
  createReview(input: MemoryId | readonly MemoryId[]): MemoryReview {
    const ids = uniqueIds(input)
    const drafts = ids.map(id => {
      const row = this.memories.drafts.find(item => item.id === id)
      if (row === undefined) throw new Error('memory: unknown pending draft')
      return structuredClone(row)
    })
    const review: MemoryReview = Object.freeze({ id: randomUUID(), drafts })
    this.reviews.set(review, structuredClone(drafts))
    return review
  }

  /** 提交同次 Host 问答的单条/批量选择；伪造、重放或内容变化均拒绝。 */
  async completeReview(review: MemoryReview, decision: MemoryDecision, signal?: AbortSignal): Promise<MemoryDecision> {
    const expected = this.reviews.get(review)
    if (expected === undefined || !isDeepStrictEqual(expected, review.drafts)) throw new Error('memory: invalid or consumed review')
    const requested = new Set(review.drafts.map(item => item.id))
    const chosen = [...decision.approve, ...decision.reject]
    if (new Set(chosen).size !== chosen.length || chosen.some(id => !requested.has(id))) throw new Error('memory: decision does not match review')
    const result = await this.mutate(document => {
      const current = review.drafts.map(item => document.drafts.find(draft => draft.id === item.id))
      if (current.some(item => item === undefined) || !isDeepStrictEqual(current, expected)) throw new Error('memory: reviewed draft changed or was already decided')
      const at = new Date().toISOString()
      for (const id of decision.approve) {
        const draft = document.drafts.find(item => item.id === id)!
        validateReferences(document, draft)
        let factId = id
        if (draft.replaces !== undefined) {
          factId = document.records.find(row => row.id === draft.replaces)!.factId
          invalidate(document, draft.replaces, id)
        }
        document.records.push({ ...structuredClone(draft), factId, status: 'active', approvedBy: review.id })
      }
      document.drafts = document.drafts.filter(item => !chosen.includes(item.id))
      document.approvals.push({ id: review.id, at, drafts: structuredClone(review.drafts), approve: [...decision.approve], reject: [...decision.reject] })
      return { approve: [...decision.approve], reject: [...decision.reject] }
    }, signal)
    this.reviews.delete(review)
    return result
  }

  /** 事实级失效包含全部取代版本及派生链；不删除 Session 或远端副本。 */
  async forget(input: MemoryId | readonly MemoryId[], signal?: AbortSignal): Promise<void> {
    const ids = uniqueIds(input)
    return this.mutate(document => { for (const id of ids) invalidate(document, id) }, signal)
  }

  /** 提供仅可追加近期条目的能力，未来 Host 调用方不能借它读取记忆。 */
  recentWriter(): RecentWriter { return Object.freeze({ append: (input: RecentNoteInput, signal?: AbortSignal) => this.appendRecent(input, signal) }) }

  /** 持久保存调用方短条目；正文是否重复按每个读取 Session 判断。 */
  async appendRecent(input: RecentNoteInput, signal?: AbortSignal): Promise<RecentNote> {
    boundedText(input.text, RECENT_HARD_BYTES, 'recent text')
    boundedText(input.source.detail, 1024, 'source detail')
    const note: RecentNote = { ...structuredClone(input), id: randomUUID(), at: new Date().toISOString(), shadowedSeqs: [] }
    if (Buffer.byteLength(contextText([note])) > this.maxBytes) return Promise.reject(new Error('memory: recent note exceeds complete context byte limit'))
    return this.mutateRecent(document => {
      const active = memoryValidity(this.memories)
      if ((input.memoryIds ?? []).some(id => !active(id))) throw new Error('memory: recent note references an unapproved or invalid memory')
      document.notes.push(note)
      return note
    }, signal)
  }

  private bounded(notes: readonly RecentNote[]): RecentNote[] {
    const active = memoryValidity(this.memories)
    const next = notes.filter(note => (note.memoryIds ?? []).every(active)).slice(-this.maxItems)
    while (next.length > 0 && Buffer.byteLength(contextText(next)) > this.maxBytes) next.shift()
    return next
  }

  /** 每次同步投影检查授权分享、本会话可见来源与长期失效关系。 */
  renderRecent(sessionId: SessionId, visible: ReadonlySet<number>): string {
    return contextText(this.bounded(this.recent.notes).filter(note => {
      if (note.sharing === 'session' && note.source.sessionId !== sessionId) return false
      return note.source.sessionId !== sessionId || !note.source.seqs.some(seq => visible.has(seq))
    }))
  }

  /** compaction 的实际表面替换完成后记录已有短要点来源，不生成摘要。 */
  recordShadowed(sessionId: SessionId, shadowed: ReadonlySet<number>): Promise<void> {
    return this.mutateRecent(document => {
      for (const note of document.notes) {
        if (note.source.sessionId === sessionId) note.shadowedSeqs = [...new Set([...note.shadowedSeqs, ...note.source.seqs.filter(seq => shadowed.has(seq))])]
      }
    })
  }

  /** turn/end 逐出失效/过界条目，不提取事实或调用模型。 */
  pruneRecent(): Promise<void> { return this.mutateRecent(() => {}) }
  /** 等待本实例已排队的写操作；业务调用的原始错误仍由其调用方处理。 */
  idle(): Promise<void> { return this.pending }
}

/** 官方产品组合显式传入写能力；不通过 Cordis 总线或模块单例寻找存储。 */
export function writeRecent(writer: RecentWriter, note: RecentNoteInput, signal?: AbortSignal): Promise<RecentNote> { return writer.append(note, signal) }
